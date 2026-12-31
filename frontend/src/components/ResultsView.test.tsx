import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { beforeEach, expect, it, vi } from "vitest";
import type { SongDetail, SongOutputRef, SongVariant } from "~/api";
import * as api from "~/api";
import ResultsView from "./ResultsView";

const revisions = new Map<number, string>();
vi.mock("~/api", async importOriginal => ({ ...(await importOriginal<typeof api>()), getOriginalKaraoke: vi.fn(), getJob: vi.fn(async (id: number) => ({
  id, song_id: 1, status: "done", result_revision: revisions.get(id) ?? null, original_key: "C major",
  manifest: [], transcript: null, lyric_pitch_lines: null, has_pitch_vocals: false,
  options: { pitch_semitones: id === 22 ? 2 : 0, tempo_percent: 100 },
  pitched_lyrics: [{ label: "lead", text: id === 22 ? "  B♭4\n[00:01] 二\n" : "  C4\n[00:01] Un\n", wide_characters: "二" }],
  pitch: { version: 1, model: "fixture", source_duration_s: 60, duration_s: 60, pitch_shift_semitones: 0,
    tempo_percent: 100, timestamp_reference: "output", pitch_reference: "output", word_alignment: null,
    words: [], tracks: [{ label: "vocals", notes: [] }] },
})) }));
vi.mock("./AudioMetadata", () => ({ default: () => null }));

const output = (identity: string, work_id: number, revision: string): SongOutputRef => ({ identity, label: identity, display_name: identity, work_id, revision, manifest: { label: identity, filename: `${identity}.mp3`, download_name: `${identity}.mp3`, duration_s: 60, size_bytes: 100 } });
const variant = (pitch: number, outputs: SongOutputRef[], karaoke: number | null = null): SongVariant => ({ pitch_semitones: pitch, tempo_percent: 100, outputs, karaoke_work_id: karaoke, karaoke_revision: karaoke ? `k${karaoke}` : null, lyrics_work_id: null, lyrics_revision: null, pitched_lyrics_work_id: null, pitched_lyrics_revision: null });
const song: SongDetail = { summary: { id: 1, title: "Song", source_type: "upload", source_value: "song.wav", created_at: 1, open_count: 1, status: "done", has_original: true, original_key: "C major", original_work_id: 4, latest_work_id: 22, active_work_id: null, active_work_ids: [], availability: { audio: true, karaoke: true, lyrics: false, pitched_lyrics: false } }, variants: [variant(0, [output("vocals", 10, "v10"), output("instruments", 11, "i11")], 12), variant(2, [output("vocals", 20, "v20"), output("instruments", 21, "i21")], 22)] };

beforeEach(() => {
  revisions.clear();
  revisions.set(12, "k12");
  revisions.set(22, "k22");
  vi.mocked(api.getJob).mockClear();
  vi.mocked(api.getOriginalKaraoke).mockClear();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
it("preloads the karaoke owner only, leaving original and stems idle", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  render(() => <ResultsView detail={song} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const karaoke = await screen.findByRole("region", { name: "Karaoke with pitches" });
  const primary = karaoke.querySelector<HTMLAudioElement>("audio")!;
  expect(primary).toHaveAttribute("preload", "auto");
  expect(primary.paused).toBe(true);
  const auxiliary = document.querySelectorAll<HTMLAudioElement>("#song-audio audio");
  expect(auxiliary).toHaveLength(3);
  auxiliary.forEach(audio => expect(audio).toHaveAttribute("preload", "none"));
  expect(play).not.toHaveBeenCalled();
});

it("automatically analyzes missing beats once per selected karaoke revision and reports failures", async () => {
  const analyze = vi.fn().mockRejectedValueOnce(new Error("source unavailable")).mockResolvedValue(undefined);
  render(() => <ResultsView detail={song} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} onAnalyzeBeats={analyze} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("source unavailable");
  expect(analyze).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 12 }));
  expect(screen.queryByRole("button", { name: "Analyze beats" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Karaoke version" }), { target: { value: "2:100" } });
  await vi.waitFor(() => expect(analyze).toHaveBeenLastCalledWith(expect.objectContaining({ id: 22 })));
  fireEvent.change(screen.getByRole("combobox", { name: "Karaoke version" }), { target: { value: "0:100" } });
  await vi.waitFor(() => expect(screen.getByRole("combobox", { name: "Karaoke version" })).toHaveValue("0:100"));
  expect(analyze).toHaveBeenCalledTimes(2);
});

it("waits for active karaoke work before automatically filling missing beats", async () => {
  const analyze = vi.fn().mockResolvedValue(undefined);
  const [detail, setDetail] = createSignal({ ...song, summary: { ...song.summary, active_work_ids: [30] } });
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} onAnalyzeBeats={analyze} />);
  await screen.findByRole("region", { name: "Karaoke with pitches" });
  expect(analyze).not.toHaveBeenCalled();
  setDetail(song);
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 12 })));
});

it("does not rerun a completed beat analysis that detected no beats", async () => {
  const completed = await api.getJob(12);
  completed.pitch!.beat_grid = { model: "fixture", beats: [] };
  vi.mocked(api.getJob).mockResolvedValueOnce(completed);
  const analyze = vi.fn();
  render(() => <ResultsView detail={{ ...song, variants: [song.variants[0]] }} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} onAnalyzeBeats={analyze} />);
  await screen.findByRole("region", { name: "Karaoke with pitches" });
  expect(analyze).not.toHaveBeenCalled();
});

it("preloads audio-only primary and releases it when navigating to another song", () => {
  const first: SongDetail = { ...song, variants: song.variants.map(item => ({ ...item, karaoke_work_id: null, karaoke_revision: null })) };
  const [detail, setDetail] = createSignal(first);
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const original = document.querySelector<HTMLAudioElement>('#song-audio audio[src*="/original"]')!;
  expect(original).toHaveAttribute("preload", "auto");
  expect(original.paused).toBe(true);
  document.querySelectorAll<HTMLAudioElement>('#song-audio audio[src*="/results/"]').forEach(audio =>
    expect(audio).toHaveAttribute("preload", "none"));
  setDetail({ ...first, summary: { ...first.summary, id: 2, original_work_id: 5 } });
  expect(original).not.toHaveAttribute("src");
  expect(document.querySelector('#song-audio audio[src*="/jobs/5/original"]')).toHaveAttribute("preload", "auto");
});

it("preloads a full-song output when neither karaoke nor original is available", () => {
  const detail: SongDetail = { ...song, summary: { ...song.summary, has_original: false, original_work_id: null },
    variants: [variant(0, [output("vocals", 10, "v10"), output("song", 11, "s11")])] };
  render(() => <ResultsView detail={detail} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  expect(document.querySelector('#song-audio audio[src*="/results/song"]')).toHaveAttribute("preload", "auto");
  expect(document.querySelector('#song-audio audio[src*="/results/vocals"]')).toHaveAttribute("preload", "none");
});


it("keeps version selectors available while a work is pending or failed", async () => {
  const pending = Promise.withResolvers<api.JobDTO>();
  vi.mocked(api.getJob).mockReturnValueOnce(pending.promise);
  const detail: SongDetail = { ...song, variants: song.variants.map(item => ({
    ...item, pitched_lyrics_work_id: item.karaoke_work_id, pitched_lyrics_revision: item.karaoke_revision,
  })) };
  render(() => <ResultsView detail={detail} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const karaoke = screen.getByRole("combobox", { name: "Karaoke version" });
  expect(screen.getByRole("combobox", { name: "Pitched lyrics version" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "vocals version" })).toBeVisible();
  pending.reject(new Error("analysis unavailable"));
  expect(await screen.findByRole("alert")).toHaveTextContent("analysis unavailable");
  expect(karaoke).toBeVisible();
  fireEvent.change(karaoke, { target: { value: "2:100" } });
  expect(await screen.findByRole("region", { name: "Karaoke with pitches" })).toBeVisible();
  expect(karaoke).toHaveValue("2:100");
});

it("changes each stem independently and uses its own physical work and revision", async () => {
  render(() => <ResultsView detail={song} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const firstKaraoke = await screen.findByRole("region", { name: "Karaoke with pitches" });
  expect(await screen.findAllByText("Source key: C major")).toHaveLength(2);
  const vocals = screen.getByRole("combobox", { name: "vocals version" });
  const instruments = screen.getByRole("combobox", { name: "instruments version" });
  fireEvent.change(vocals, { target: { value: "2:100" } });
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/20/results/vocals?revision=v20");
  expect(screen.getByRole("link", { name: "Download instruments.mp3" })).toHaveAttribute("href", "/api/jobs/11/results/instruments?revision=i11");
  expect(instruments).toHaveValue("0:100");
  expect(screen.getByRole("combobox", { name: "Karaoke version" })).toHaveValue("0:100");
  expect(screen.getByRole("link", { name: "Download original" })).toHaveAttribute("href", "/api/jobs/4/original");
  fireEvent.change(screen.getByRole("combobox", { name: "Karaoke version" }), { target: { value: "2:100" } });
  expect(vocals).toHaveValue("2:100");
  await vi.waitFor(() => expect(screen.getByRole("region", { name: "Karaoke with pitches" })).not.toBe(firstKaraoke));
  expect(vi.mocked(api.getJob)).toHaveBeenCalledWith(22);
});

it("keeps an explicitly chosen pitched-lyrics version when karaoke changes independently", async () => {
  const detail: SongDetail = { ...song, variants: song.variants.map(item => ({
    ...item, pitched_lyrics_work_id: item.karaoke_work_id, pitched_lyrics_revision: item.karaoke_revision,
  })) };
  render(() => <ResultsView detail={detail} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  await screen.findByRole("region", { name: "Aligned pitch and lyric text" });
  const pitched = screen.getByRole("combobox", { name: "Pitched lyrics version" });
  const karaoke = screen.getByRole("combobox", { name: "Karaoke version" });
  fireEvent.change(pitched, { target: { value: "2:100" } });
  await vi.waitFor(() => expect(screen.getByRole("region", { name: "Aligned pitch and lyric text" }).textContent).toBe("  B♭4\n[00:01] 二\n"));
  fireEvent.change(karaoke, { target: { value: "2:100" } });
  fireEvent.change(karaoke, { target: { value: "0:100" } });
  expect(pitched).toHaveValue("2:100");
  expect(screen.getByRole("region", { name: "Aligned pitch and lyric text" }).textContent).toBe("  B♭4\n[00:01] 二\n");
});

it("seeks the karaoke work matching the pitched lyrics version, not the lyrics work", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const detail: SongDetail = { ...song, variants: [
    song.variants[0],
    { ...song.variants[1], pitched_lyrics_work_id: 12, pitched_lyrics_revision: "k12" },
  ] };
  render(() => <ResultsView detail={detail} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const scroll = vi.fn();
  document.querySelector<HTMLElement>("#song-karaoke")!.scrollIntoView = scroll;
  const timestamp = await screen.findByRole("button", { name: "[00:01] — go to karaoke" });
  fireEvent.click(timestamp);
  await vi.waitFor(() => expect(screen.getByRole("combobox", { name: "Karaoke version" })).toHaveValue("2:100"));
  await vi.waitFor(() => expect(document.querySelector<HTMLAudioElement>(".pitch-view audio:not([hidden])")?.currentTime).toBe(1));
  expect(document.activeElement?.id).toBe("song-karaoke");
  expect(play).not.toHaveBeenCalled();
  expect(scroll).toHaveBeenCalled();
});

it("does not replay a lyric seek into a regenerated karaoke revision", async () => {
  const first: SongDetail = { ...song, variants: [
    { ...song.variants[0], pitched_lyrics_work_id: 12, pitched_lyrics_revision: "k12" },
  ] };
  const [detail, setDetail] = createSignal(first);
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  document.querySelector<HTMLElement>("#song-karaoke")!.scrollIntoView = vi.fn();
  fireEvent.click(await screen.findByRole("button", { name: "[00:01] — go to karaoke" }));
  await vi.waitFor(() => expect(document.querySelector<HTMLAudioElement>(".pitch-view audio")?.currentTime).toBe(1));
  revisions.set(12, "new");
  setDetail({ ...first, variants: [{ ...first.variants[0], karaoke_revision: "new" }] });
  await vi.waitFor(() => expect(document.querySelector<HTMLAudioElement>(".pitch-view audio")?.currentTime).toBe(0));
});

it("reports a visible flagged lyrics work even when the latest work is audio-only", async () => {
  const load = vi.mocked(api.getJob).getMockImplementation()!;
  vi.mocked(api.getJob)
    .mockImplementationOnce(id => load(id))
    .mockImplementationOnce(async id => ({ ...await load(id), lyrics_need_verification: true }));
  const detail: SongDetail = { ...song, summary: { ...song.summary, latest_work_id: 99 }, variants: [
    { ...song.variants[0], lyrics_work_id: 22, lyrics_revision: "k22" },
  ] };
  const notify = vi.fn();
  render(() => <ResultsView detail={detail} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} onVerificationNeeded={notify} />);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect(notify.mock.calls[0][0].id).toBe(22);
  expect(document.querySelector<HTMLAudioElement>(".pitch-view audio")).toHaveAttribute("src", expect.stringContaining("/jobs/4/original"));
});

it("shows the actual remaining version when the selected stem variant disappears", () => {
  const third = variant(3, [output("vocals", 30, "v30")]);
  const [detail, setDetail] = createSignal({ ...song, variants: [...song.variants, third] });
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const vocals = screen.getByRole("combobox", { name: "vocals version" });
  fireEvent.change(vocals, { target: { value: "2:100" } });
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/20/results/vocals?revision=v20");
  setDetail({ ...song, variants: [song.variants[0], third] });
  expect(vocals).toHaveValue("0:100");
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
});

it("uses the song's verified source key for audio-only results even when the original work has no key", async () => {
  const current: SongDetail = {
    summary: { ...song.summary, original_key: "D major", availability: { audio: true, karaoke: false, lyrics: false, pitched_lyrics: false } },
    variants: [variant(0, [output("vocals", 10, "v10")])],
  };
  const load = vi.mocked(api.getJob).getMockImplementation()!;
  vi.mocked(api.getJob).mockResolvedValueOnce({ ...await load(4), original_key: null });
  render(() => <ResultsView detail={current} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  expect(await screen.findByText("Original key: D major")).toBeVisible();
  expect(screen.getByText("Source key: D major")).toBeVisible();
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
});

it("keeps completed downloads visible while another work runs or fails", async () => {
  const [detail, setDetail] = createSignal(song);
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const vocals = screen.getByRole("link", { name: "Download vocals.mp3" });
  expect(vocals).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
  setDetail({ ...song, summary: { ...song.summary, status: "running", latest_work_id: 99, active_work_id: 99, active_work_ids: [99] } });
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
  setDetail({ ...song, summary: { ...song.summary, status: "failed", latest_work_id: 99, active_work_id: null, active_work_ids: [] } });
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
});

it("reloads a changed physical work revision without losing existing output links", async () => {
  const [detail, setDetail] = createSignal(song);
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const oldKaraoke = await screen.findByRole("region", { name: "Karaoke with pitches" });
  revisions.set(12, "regenerated");
  setDetail({ ...song, variants: [{ ...song.variants[0], karaoke_revision: "regenerated" }, song.variants[1]] });
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
  await vi.waitFor(() => expect(screen.getByRole("region", { name: "Karaoke with pitches" })).not.toBe(oldKaraoke));
  expect(vi.mocked(api.getJob).mock.calls.filter(([id]) => id === 12)).toHaveLength(2);
});

it("reports a failed lazy work load without removing completed audio", async () => {
  vi.mocked(api.getJob).mockRejectedValueOnce(new Error("analysis unavailable"));
  render(() => <ResultsView detail={song} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("analysis unavailable");
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
});

it("discards a newer work generation until song detail catches up", async () => {
  const pending = Promise.withResolvers<api.JobDTO>();
  const load = vi.mocked(api.getJob).getMockImplementation()!;
  vi.mocked(api.getJob).mockReturnValueOnce(pending.promise);
  const [detail, setDetail] = createSignal(song);
  const stale = vi.fn();
  render(() => <ResultsView detail={detail()} onReset={vi.fn()} refreshToken={0} onStaleDetail={stale} />);
  revisions.set(12, "new-generation");
  pending.resolve(await load(12));
  await vi.waitFor(() => expect(stale).toHaveBeenCalledWith(song.summary.id));
  expect(screen.queryByRole("region", { name: "Karaoke with pitches" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
  setDetail({ ...song, variants: [{ ...song.variants[0], karaoke_revision: "new-generation" }, song.variants[1]] });
  expect(await screen.findByRole("region", { name: "Karaoke with pitches" })).toBeInTheDocument();
});

it("retries a failed lazy load only when the user explicitly refreshes the song", async () => {
  vi.mocked(api.getJob).mockRejectedValueOnce(new Error("analysis unavailable"));
  const [refreshToken, setRefreshToken] = createSignal(0);
  render(() => <ResultsView detail={song} onReset={vi.fn()} refreshToken={refreshToken()} onStaleDetail={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("analysis unavailable");
  expect(vi.mocked(api.getJob).mock.calls.filter(([id]) => id === 12)).toHaveLength(1);
  setRefreshToken(1);
  expect(await screen.findByRole("region", { name: "Karaoke with pitches" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(vi.mocked(api.getJob).mock.calls.filter(([id]) => id === 12)).toHaveLength(2);
});

it("offers Original after only a shifted karaoke submission and keeps its cache and audio separate", async () => {
  const shiftedVariant = { ...song.variants[0], pitch_semitones: -3, tempo_percent: 125 };
  const load = vi.mocked(api.getJob).getMockImplementation()!;
  const base = await load(12);
  const shifted = { ...base, options: { ...base.options, pitch_semitones: -3, tempo_percent: 125 },
    pitch: { ...base.pitch!, pitch_shift_semitones: -3, tempo_percent: 125 } };
  const original = { ...base, has_pitch_vocals: false, manifest: [],
    options: { ...base.options, pitch_semitones: 0, tempo_percent: 100 } };
  vi.mocked(api.getJob).mockResolvedValueOnce(shifted);
  vi.mocked(api.getOriginalKaraoke).mockResolvedValueOnce(original);
  render(() => <ResultsView detail={{ ...song, variants: [shiftedVariant] }} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  const shiftedView = await screen.findByRole("region", { name: "Karaoke with pitches" });
  const selector = screen.getByRole("combobox", { name: "Karaoke version" });
  expect(selector).toHaveValue("-3:125");
  expect(screen.getByRole("option", { name: "Original · Pitch +0 · Tempo 100%" })).toBeInTheDocument();
  fireEvent.change(selector, { target: { value: "0:100" } });
  await vi.waitFor(() => expect(screen.getByRole("region", { name: "Karaoke with pitches" })).not.toBe(shiftedView));
  expect(api.getOriginalKaraoke).toHaveBeenCalledWith(12);
  expect(screen.getByRole("region", { name: "Karaoke with pitches" }).querySelector("audio")).toHaveAttribute("src", "/api/jobs/4/original?playback=1");
  expect(screen.queryByRole("button", { name: "Recover cached vocals" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Download vocals.mp3" })).toHaveAttribute("href", "/api/jobs/10/results/vocals?revision=v10");
  fireEvent.change(selector, { target: { value: "-3:125" } });
  await vi.waitFor(() => expect(screen.getByRole("region", { name: "Karaoke with pitches" })).toHaveTextContent("Tempo: 125%"));
  fireEvent.change(selector, { target: { value: "0:100" } });
  await vi.waitFor(() => expect(screen.getByRole("region", { name: "Karaoke with pitches" })).toHaveTextContent("Tempo: 100%"));
  expect(api.getOriginalKaraoke).toHaveBeenCalledTimes(1);
});

it("does not offer an original reference without an available original recording", async () => {
  render(() => <ResultsView detail={{ ...song,
    summary: { ...song.summary, has_original: false, original_work_id: null },
    variants: [song.variants[1]],
  }} onReset={vi.fn()} refreshToken={0} onStaleDetail={vi.fn()} />);
  await screen.findByRole("region", { name: "Karaoke with pitches" });
  expect(screen.queryByRole("combobox", { name: "Karaoke version" })).not.toBeInTheDocument();
});
