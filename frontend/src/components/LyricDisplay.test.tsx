import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "~/api";
import type { JobDTO, LearningDocument, LyricViewMode, LyricViewResult } from "~/api";
import { displayKey, LyricDisplayProvider, romanizationModes } from "~/lib/lyricDisplay";
import TranscriptView from "./TranscriptView";
import PitchedLyricsView from "./PitchedLyricsView";
import TimelineKaraoke from "./TimelineKaraoke";
import LearnLyrics from "./LearnLyrics";

vi.mock("~/api", async original => ({
  ...await original<typeof import("~/api")>(), prepareLyricView: vi.fn(),
  learningProgress: vi.fn(), saveLearningPreferences: vi.fn(),
}));

function fixture(language = "ko", source = "안녕 세상"): JobDTO {
  const [first, second = ""] = source.split(" ");
  return {
    id: 7, song_id: 7, status: "done", position: null, source_type: "upload", source_value: "song.wav", title: "Song",
    progress: { steps: ["source", "lyrics", "pitch"], current: null }, original_key: "Bb minor", output_key: "Bb minor",
    result_revision: "rev", manifest: [], error_message: null, created_at: 1, has_original: false,
    has_pitch_vocals: false, lyric_pitch_lines: null,
    options: { extract_vocals: false, extract_instruments: false, extract_lyrics: true, detect_pitch: true,
      extract_pitched_lyrics: true, mixes: [], decrowd: false, decrowd_vocals: false, dereverb: false, genders: false,
      lead_backing: false, drums: false, pitch_semitones: 0, tempo_percent: 100 },
    transcript: { segments: [{ start_s: 1, end_s: 3, text: source }], sections: [], language,
      status: "recognized", timestamp_reference: "original", structure_model: null,
      words: [{ start_s: 1, end_s: 2, text: first, probability: null }, { start_s: 2, end_s: 3, text: second, probability: null }],
      presentation_lines: [{ text: source, source_kind: "segment", source_index: 0, canonical_line_index: null,
        onset_s: 1, end_s: 3, onset_source: "acoustic", words: [{ word_index: 0, token_index: 0 }, { word_index: 1, token_index: 1 }] }],
      timestamped_text: `[00:01] ${source}\n` },
    pitched_lyrics: [{ label: "vocals", text: `Gb3\n[00:01] ${source}\n`, wide_characters: first + second }],
    pitch: { version: 2, model: "MuScriptor/muscriptor-large", source_duration_s: 4, duration_s: 4, pitch_shift_semitones: 0,
      tempo_percent: 100, timestamp_reference: "output", pitch_reference: "output", word_alignment: null, words: [], tracks: [] },
  };
}
function converted(job: JobDTO, mode: LyricViewMode): LyricViewResult {
  const source = job.transcript!.segments[0].text;
  const output = mode === "english" ? "Hello world" : "annyeong sesang";
  const values: Record<string, string> = { [displayKey(source)]: output };
  source.split(" ").forEach((word, index) => {
    values[displayKey(word, source)] = output.split(" ")[index] ?? word;
    values[displayKey(word)] = output.split(" ")[index] ?? word;
  });
  return { work_id: job.id, revision: job.result_revision, mode, model: "openai/gpt-5.4-mini", language: job.transcript!.language,
    values, rows: [{ source, prefix: "[00:01] ", key: displayKey(source), text: output }],
    pitched_lyrics: mode === "english" ? [] : [{ label: "vocals", text: `Gb3\n[00:01] ${output}\n`, wide_characters: "" }] };
}
function learning(job: JobDTO): LearningDocument {
  return { document_version: "native-doc", saving_available: true,
    lines: [{ id: "native-line", text: job.transcript!.segments[0].text, onset_s: 1, end_s: 3, playback_end_s: 3, onset_source: "acoustic" }],
    sections: [], progress: { hint_level: "full", section_id: null, line_id: "native-line", difficulties: {} } };
}

beforeEach(() => {
  vi.mocked(api.prepareLyricView).mockImplementation(async (_id, _revision, mode) => converted(fixture(), mode));
  vi.mocked(api.learningProgress).mockResolvedValue(learning(fixture()));
  vi.mocked(api.saveLearningPreferences).mockImplementation(async (_id, update) => {
    const document = learning(fixture());
    return { ...document, progress: { ...document.progress, ...update } };
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("language-appropriate lyric alternatives", () => {
  it.each([
    ["ja", "今日 は", ["romaji"]], ["zh-Hant", "你好 世界", ["pinyin"]],
    ["ko", "안녕 세상", ["revised"]], ["English", "안녕 세상", ["revised"]],
    [null, "東京", ["romaji", "pinyin"]], ["en", "Hello world", []],
  ] as const)("offers only applicable romanization for %s / %s", (language, text, modes) => {
    expect(romanizationModes(language, text)).toEqual(modes);
  });

  it("shares on-demand conversion across all lyric frames without changing source words or timing", async () => {
    const job = fixture();
    const original = structuredClone(job);
    render(() => <LyricDisplayProvider job={job}>
      <TranscriptView job={job} /><PitchedLyricsView job={job} />
      <TimelineKaraoke job={job} position={1.5} /><LearnLyrics job={job} />
    </LyricDisplayProvider>);
    await screen.findByRole("button", { name: "안녕 세상" });
    expect(api.prepareLyricView).not.toHaveBeenCalled();
    const current = screen.getByRole("group", { name: "Current lyrics" });
    const originalWord = current.querySelector(".timeline-karaoke-word")!;
    expect(originalWord).toHaveAttribute("data-state", "active");
    fireEvent.click(screen.getAllByRole("button", { name: "Revised Romanization", exact: true })[0]);
    await waitFor(() => expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("annyeong sesang"));
    expect(screen.getByRole("region", { name: "Aligned pitch and lyric text" })).toHaveTextContent("Gb3");
    expect(screen.getByRole("region", { name: "Aligned pitch and lyric text" })).toHaveTextContent("annyeong sesang");
    expect(current.querySelector(".timeline-karaoke-word")).toBe(originalWord);
    expect(originalWord).toHaveTextContent("annyeong");
    expect(originalWord).toHaveAttribute("data-state", "active");
    fireEvent.click(screen.getAllByRole("button", { name: "English", exact: true })[0]);
    await waitFor(() => expect(current.querySelector(".timeline-karaoke-english")).toHaveTextContent("Hello world"));
    expect(screen.getByLabelText("Timestamped lyrics").textContent).toBe("[00:01] annyeong sesang\n[00:01] ↳ Hello world\n");
    expect(screen.getByRole("region", { name: "Line-by-line English" })).toHaveTextContent("Hello world");
    fireEvent.click(screen.getAllByRole("button", { name: "Original", exact: true })[0]);
    expect(originalWord).toHaveTextContent("안녕");
    expect(current.querySelector(".timeline-karaoke-english")).toHaveTextContent("Hello world");
    fireEvent.click(screen.getAllByRole("button", { name: "Revised Romanization", exact: true })[0]);
    expect(api.prepareLyricView).toHaveBeenCalledTimes(2);
    expect(job).toEqual(original);
    expect(screen.getByRole("link", { name: "Download lyrics with pitches TXT" })).toHaveAttribute("href", "/api/jobs/7/pitched-lyrics/vocals/download?revision=rev");
  });

  it("masks English independently during practice and retains native learning identities", async () => {
    const job = fixture();
    render(() => <LearnLyrics job={job} />);
    await screen.findByRole("button", { name: "Practice" });
    fireEvent.click(screen.getByRole("button", { name: "Revised Romanization", exact: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: "annyeong sesang" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "English", exact: true }));
    await screen.findByText("Hello world");
    fireEvent.click(screen.getByRole("button", { name: "Practice" }));
    const practice = await screen.findByRole("region", { name: "Practice line" });
    expect(practice).not.toHaveTextContent("Hello world");
    expect(within(practice).getByRole("button", { name: "Reveal word 1" })).toHaveTextContent("anny••••");
    fireEvent.click(within(practice).getByRole("button", { name: "Reveal word 1" }));
    expect(practice).not.toHaveTextContent("Hello world");
    fireEvent.click(within(practice).getByRole("button", { name: "Reveal line" }));
    expect(practice).toHaveTextContent("Hello world");
    expect(api.saveLearningPreferences).toHaveBeenCalledWith(7, { document_version: "native-doc", hint_level: "partial" });
  });

  it("keeps Original available through failure and retries explicitly", async () => {
    vi.mocked(api.prepareLyricView).mockRejectedValueOnce(new Error("Provider unavailable"));
    render(() => <TranscriptView job={fixture()} />);
    fireEvent.click(screen.getByRole("button", { name: "Revised Romanization", exact: true }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Provider unavailable");
    expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("안녕 세상");
    fireEvent.click(screen.getByRole("button", { name: "Original", exact: true }));
    expect(screen.getByRole("button", { name: "Original", exact: true })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Revised Romanization", exact: true }));
    await waitFor(() => expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("annyeong sesang"));
    expect(api.prepareLyricView).toHaveBeenCalledTimes(2);
  });

  it("aborts stale results on revision change but retains a completed display through same-revision refresh", async () => {
    const [job, setJob] = createSignal(fixture());
    render(() => <TranscriptView job={job()} />);
    fireEvent.click(screen.getByRole("button", { name: "Revised Romanization", exact: true }));
    await waitFor(() => expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("annyeong sesang"));
    setJob({ ...job(), title: "Updated title" });
    expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("annyeong sesang");
    let resolve!: (value: LyricViewResult) => void;
    vi.mocked(api.prepareLyricView).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByRole("button", { name: "English", exact: true }));
    const signal = vi.mocked(api.prepareLyricView).mock.calls.at(-1)![3];
    setJob({ ...job(), result_revision: "new" });
    expect(signal.aborted).toBe(true);
    resolve(converted(fixture(), "english"));
    await Promise.resolve();
    expect(screen.getByRole("button", { name: "Original", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Timestamped lyrics")).not.toHaveTextContent("Hello world");
    expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("안녕 세상");
  });

  it("does not share lyric results across disposed account/document controllers", async () => {
    const first = render(() => <TranscriptView job={fixture()} />);
    fireEvent.click(screen.getByRole("button", { name: "Revised Romanization", exact: true }));
    await waitFor(() => expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("annyeong sesang"));
    first.unmount();
    render(() => <TranscriptView job={fixture()} />);
    expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("안녕 세상");
    fireEvent.click(screen.getByRole("button", { name: "Revised Romanization", exact: true }));
    await waitFor(() => expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("annyeong sesang"));
    expect(api.prepareLyricView).toHaveBeenCalledTimes(2);
  });
});

it("keeps unchecked historical lyrics visibly unverified in every lyric frame", () => {
  const work = fixture("en", "Silver night");
  render(() => <><TranscriptView job={work} /><PitchedLyricsView job={work} /></>);
  const notices = screen.getAllByRole("note", { name: "Lyric source verification" });
  expect(notices).toHaveLength(2);
  for (const notice of notices) expect(notice).toHaveTextContent("have not been independently source-checked");
  expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("Silver night");
});

it("shows unresolved source alternatives and never calls a source outage verified", () => {
  const work = fixture("en", "Silver night");
  work.transcript!.reference = {
    status: "partial", reason: "Synthetic comparison", provider: "Synthetic",
    source_url: null, record_id: null, artist: "Test", title: "Song", album: null,
    duration_s: 4, agreement: null, corrections: [], original_segments: [], original_words: [],
    lines: [{ text: "Silver night", status: "unconfirmed", support: 0, start_s: null, end_s: null,
      reason: "Acoustic evidence is insufficient", unconfirmed_words: ["night"], recognized_variant: null,
      proposed_text: "Silver light", verification_status: "conflict" }],
    source_verification: { status: "unavailable", reason: "Source provider is offline.",
      model: "openai/gpt-5.4-mini", policy: "synthetic-policy", sources: [] },
    source_verification_expires_at: Date.now() / 1000 + 600,
  };
  render(() => <TranscriptView job={work} />);
  expect(screen.getByRole("note", { name: "Lyric source verification" })).toHaveTextContent("unavailable");
  expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("Silver night");
  fireEvent.click(screen.getByText("Online alignment and raw recognition details", { exact: true }));
  fireEvent.click(screen.getByText("Canonical reference order and audio support", { exact: true }));
  expect(screen.getByText("Unresolved source alternative: Silver light. Not accepted as a correction.")).toBeVisible();
});
