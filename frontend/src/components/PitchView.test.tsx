import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobDTO, PitchAnalysisDTO, SongOutputRef } from "~/api";
import { BeatMetronome } from "~/lib/beatMetronome";
import { TimingAudio } from "~/lib/timingAudio";
import KaraokePitchView from "./PitchView";
import TranscriptView from "./TranscriptView";

const pitch: PitchAnalysisDTO = {
  version: 1, model: "torchcrepe/full", source_duration_s: 87.5, duration_s: 70,
  pitch_shift_semitones: 1.25, tempo_percent: 125,
  timestamp_reference: "output", pitch_reference: "output", word_alignment: "whisper-approximate",
  words: [{ start_s: 1, end_s: 3, text: "world", probability: 0.9 }],
  tracks: [{ label: "vocals", notes: [
    { start_s: 1, end_s: 2, midi: 61.25, frequency_hz: 281.1, note: "C#4", cents: 25, confidence: 0.9, word_indices: [0] },
    { start_s: 2, end_s: 3, midi: 63.25, frequency_hz: 315.5, note: "D#4", cents: 25, confidence: 0.8, word_indices: [0] },
    { start_s: 59.999, end_s: 61.001, midi: 64.25, frequency_hz: 334.4, note: "E4", cents: 25, confidence: 0.85, word_indices: [] },
  ] }, { label: "backing", notes: [] }],
};
function job(): JobDTO {
  return {
    id: 7, song_id: 7, status: "done", position: null, source_type: "upload", source_value: "voice.ogg", title: "voice.ogg",
    progress: { steps: ["source", "analysis", "separation", "lyrics", "pitch", "export"], current: null },
    original_key: null, output_key: null, result_revision: null, transcript: null, error_message: null, created_at: 1, has_original: true,
    lyric_pitch_lines: null,
    has_pitch_vocals: true,
    options: { detect_pitch: true, extract_lyrics: true, extract_vocals: true, extract_instruments: false,
      extract_pitched_lyrics: false,
      mixes: [],
      decrowd: false, decrowd_vocals: false, dereverb: false, genders: false, lead_backing: false, drums: false,
      pitch_semitones: 1.25, tempo_percent: 125 },
    manifest: [{ label: "vocals", filename: "vocals.mp3", download_name: "voice-vocals.mp3", duration_s: 1, size_bytes: 100 }],
    pitch,
  };
}
// Historical fixtures describe one physical work; production receives library refs.
function fixtureOutputs(source: JobDTO): SongOutputRef[] {
  return (source.manifest ?? []).map(manifest => ({
    identity: manifest.label, label: manifest.label, display_name: manifest.display_name ?? manifest.label,
    work_id: source.id, revision: source.result_revision, manifest,
  }));
}
const PitchView = (props: { job: JobDTO }) => <KaraokePitchView job={props.job}
  outputs={fixtureOutputs(props.job)} originalWorkId={props.job.has_original ? props.job.id : null} />;
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
it("preloads only the selected reference without starting playback and releases it on revision change", () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const [current, setCurrent] = createSignal({ ...job(), result_revision: "before" });
  render(() => <PitchView job={current()} />);
  const first = document.querySelector<HTMLAudioElement>(".pitch-view audio")!;
  expect(first).toHaveAttribute("preload", "auto");
  expect(first).toHaveAttribute("src", "/api/jobs/7/original?playback=1");
  expect(document.querySelectorAll(".pitch-view audio[src]")).toHaveLength(1);
  expect(first.paused).toBe(true);
  expect(play).not.toHaveBeenCalled();
  setCurrent({ ...current(), result_revision: "after" });
  const next = document.querySelector<HTMLAudioElement>(".pitch-view audio")!;
  expect(next).not.toBe(first);
  expect(first).not.toHaveAttribute("src");
  expect(next).toHaveAttribute("preload", "auto");
  expect(play).not.toHaveBeenCalled();
});

it("reloads same-job pitch media when regenerated output revision changes", async () => {
  const base = job();
  const initial: JobDTO = {
    ...base,
    result_revision: "revision-before",
    manifest: [...(base.manifest ?? []), {
      label: "song", filename: "song.mp3", download_name: "song.mp3", size_bytes: 100, duration_s: 1,
    }],
  };
  const [currentJob, setCurrentJob] = createSignal(initial);
  render(() => <PitchView job={currentJob()} />);
  const source = document.querySelector<HTMLAudioElement>('audio[src*="/results/song"]')!;
  expect(source.getAttribute("src")).toBe("/api/jobs/7/results/song?revision=revision-before&playback=1");
  setCurrentJob({ ...initial, result_revision: "revision-after" });
  await waitFor(() => expect(document.querySelector<HTMLAudioElement>('audio[src*="/results/song"]')?.getAttribute("src"))
    .toBe("/api/jobs/7/results/song?revision=revision-after&playback=1"));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("shows nominal model notes without invented confidence or measured cents", async () => {
  const source = job();
  source.pitch = {
    ...pitch, model: "MuScriptor/muscriptor-large",
    tracks: [{ label: "vocals", notes: [
      { ...pitch.tracks[0].notes[0], confidence: null, cents: null },
    ] }],
  };
  render(() => <PitchView job={source} />);
  const timeline = screen.getByRole("region", { name: "Scrollable vocal melody timeline" });
  const modelNote = within(timeline).getByRole("button", { name: /^C#4;.*estimated pitch, unverified/ });
  expect(modelNote).toHaveClass("pitch-note-unverified");
  expect(modelNote.getAttribute("aria-label")).not.toMatch(/confidence|cents|Hz/);
  await userEvent.click(modelNote);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("Estimated pitch, unverified");
  expect(document.querySelector(".pitch-selection")).not.toHaveTextContent(/281\.1|Hz|confidence|cents/);
});

it("shows a detuned vocal center and quality without treating confidence as probability", async () => {
  render(() => <PitchView job={job()} />);
  const note = screen.getByRole("button", { name: /^C#4, \+25 cents;/ });
  expect(note).not.toHaveClass("pitch-note-unverified");
  expect(note).toHaveAttribute("aria-label", expect.stringContaining("measured center 281.1 Hz; confidence quality 90% (not a calibrated probability)"));
  await userEvent.click(note);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("+25 cents · Measured center 281.1 Hz · confidence quality 90% (not a calibrated probability)");
  const rect = note.querySelector("rect")!;
  const next = screen.getByRole("button", { name: /^D#4, \+25 cents;/ }).querySelector("rect")!;
  expect(Number(rect.getAttribute("y")) - Number(next.getAttribute("y"))).toBe(48);
  expect(Number(rect.getAttribute("y")) % 24).toBe(20);
});

it("transposes the displayed reference without changing its processed source or playback time", async () => {
  const source = job();
  const [currentJob, setCurrentJob] = createSignal(source);
  render(() => <PitchView job={currentJob()} />);
  const player = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  player.currentTime = 12;
  const timeline = screen.getByRole("region", { name: "Scrollable vocal melody timeline" });
  timeline.scrollTop = 160;
  timeline.scrollLeft = 90;
  const noteY = (name: RegExp) => Number(within(timeline).getByRole("button", { name }).querySelector("rect")!.getAttribute("y"));
  const originalY = noteY(/^C#4, \+25 cents/);
  await userEvent.click(screen.getByRole("button", { name: "Raise reference pitch one semitone" }));
  expect(noteY(/^D4, \+25 cents/)).toBe(originalY - 24);
  expect(timeline.scrollTop).toBe(160);
  expect(timeline.scrollLeft).toBe(90);
  expect(screen.getByText("Reference pitch: +1 semitones")).toBeInTheDocument();
  expect(player.currentTime).toBe(12);
  expect(source.pitch!.tracks[0].notes[0].note).toBe("C#4");
  await userEvent.click(screen.getByRole("button", { name: "Raise reference pitch one octave" }));
  expect(within(timeline).getByRole("button", { name: /^D5, \+25 cents/ })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Lower reference pitch one octave" }));
  expect(within(timeline).getByRole("button", { name: /^D4, \+25 cents/ })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Lower reference pitch one semitone" }));
  await userEvent.click(screen.getByRole("button", { name: "Lower reference pitch one semitone" }));
  expect(noteY(/^C4, \+25 cents/)).toBe(originalY + 24);
  setCurrentJob({ ...source, id: 8 });
  expect(screen.getByText("Reference pitch: 0 semitones")).toBeInTheDocument();
  expect(within(screen.getByRole("region", { name: "Scrollable vocal melody timeline" })).getByRole("button", { name: /^C#4, \+25 cents/ })).toBeInTheDocument();
});

it("only offers octave shifts when a full twelve semitones fit", async () => {
  render(() => <PitchView job={job()} />);
  const upOctave = screen.getByRole("button", { name: "Raise reference pitch one octave" });
  const downOctave = screen.getByRole("button", { name: "Lower reference pitch one octave" });
  await userEvent.click(upOctave);
  await userEvent.click(screen.getByRole("button", { name: "Raise reference pitch one semitone" }));
  expect(screen.getByText("Reference pitch: +13 semitones")).toBeInTheDocument();
  expect(upOctave).toBeDisabled();
  await userEvent.click(downOctave);
  expect(screen.getByText("Reference pitch: +1 semitones")).toBeInTheDocument();
  await userEvent.click(downOctave);
  await userEvent.click(screen.getByRole("button", { name: "Lower reference pitch one semitone" }));
  await userEvent.click(screen.getByRole("button", { name: "Lower reference pitch one semitone" }));
  expect(screen.getByText("Reference pitch: -13 semitones")).toBeInTheDocument();
  expect(downOctave).toBeDisabled();
  await userEvent.click(upOctave);
  expect(screen.getByText("Reference pitch: -1 semitones")).toBeInTheDocument();
});

it("toggles both octave guides around the shifted reference without moving or altering the primary notes", async () => {
  const source = job();
  render(() => <PitchView job={source} />);
  const viewport = screen.getByRole("region", { name: "Scrollable vocal melody timeline" });
  const player = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  player.currentTime = 9;
  viewport.scrollLeft = 100;
  viewport.scrollTop = 140;
  await userEvent.click(screen.getByRole("button", { name: "Raise reference pitch one semitone" }));
  const primary = within(viewport).getByRole("button", { name: /^D4, \+25 cents/ });
  const y = Number(primary.querySelector("rect")!.getAttribute("y"));
  const controls = screen.getByRole("group", { name: "Reference pitch controls" });
  expect(within(controls).getByRole("button", { name: "Lower reference pitch one octave" })).toBeInTheDocument();
  expect(within(controls).getByRole("button", { name: "Raise reference pitch one octave" })).toBeInTheDocument();
  const toggle = within(controls).getByRole("button", { name: "Octave guides" });
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(toggle);
  const guides = viewport.querySelector(".pitch-octave-guides")!;
  expect(guides.querySelector('[data-note="D3"] rect')).toHaveAttribute("y", String(y + 288));
  expect(guides.querySelector('[data-note="D5"] rect')).toHaveAttribute("y", String(y - 288));
  expect(Number(primary.querySelector("rect")!.getAttribute("y"))).toBe(y);
  expect(viewport.scrollLeft).toBe(100);
  expect(viewport.scrollTop).toBe(140);
  expect(player.currentTime).toBe(9);
  expect(source.pitch!.tracks[0].notes[0].note).toBe("C#4");
  await userEvent.click(toggle);
  expect(guides.querySelectorAll("rect")).toHaveLength(0);
  expect(toggle).toHaveAttribute("aria-pressed", "false");
});

function scrollPlayer(source = job()) {
  const rendered = render(() => <PitchView job={source} />);
  const audio = source.has_original && source.manifest?.some(item => item.label === "vocals")
    ? chooseBackground("Just vocals") : document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  const viewport = screen.getByRole("region", { name: "Scrollable vocal melody timeline" });
  const state = { paused: false };
  Object.defineProperties(audio, {
    paused: { configurable: true, get: () => state.paused },
    readyState: { configurable: true, value: 4 },
  });
  Object.defineProperties(viewport, {
    clientWidth: { configurable: true, value: 300 },
    clientHeight: { configurable: true, value: 240 },
    scrollWidth: { configurable: true, value: 50_000 },
    scrollHeight: { configurable: true, value: 4000 },
    onscrollend: { configurable: true, value: null },
  });
  fireEvent.input(screen.getByRole("slider", { name: "Melody zoom" }), { target: { value: "100" } });
  const time = (seconds: number) => { audio.currentTime = seconds; fireEvent.timeUpdate(audio); };
  const scroll = (left: number, top = viewport.scrollTop) => {
    viewport.scrollLeft = left;
    viewport.scrollTop = top;
    fireEvent.scroll(viewport);
  };
  const wheel = (left: number, top = viewport.scrollTop) => {
    fireEvent.wheel(viewport, { deltaX: left - viewport.scrollLeft, deltaY: top - viewport.scrollTop });
    scroll(left, top);
  };
  const end = () => fireEvent(viewport, new Event("scrollend", { bubbles: true }));
  const browsing = () => Boolean(document.querySelector(".pitch-follow-status")?.textContent?.includes("Auto-follow paused while browsing."));
  return { ...rendered, audio, viewport, state, time, scroll, wheel, end, browsing };
}

function animationFrames() {
  let next = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callbacks.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { callbacks.delete(id); });
  return (time = 0) => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const callback of pending) callback(time);
  };
}

function keyboardPlayer(source = job()) {
  const player = scrollPlayer(source);
  player.state.paused = true;
  const play = vi.spyOn(player.audio, "play").mockImplementation(() => {
    player.state.paused = false;
    fireEvent.play(player.audio);
    return Promise.resolve();
  });
  Object.defineProperty(player.audio, "pause", { configurable: true, value: vi.fn(() => {
    player.state.paused = true;
    fireEvent.pause(player.audio);
  }) });
  return { ...player, play };
}

it("centers active reference notes smoothly without overriding a manual vertical browse", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [
    { ...pitch.tracks[0].notes[0], midi: 80, start_s: 1, end_s: 3 },
    { ...pitch.tracks[0].notes[0], midi: 60, start_s: 1, end_s: 3 },
    { ...pitch.tracks[0].notes[0], midi: 40, start_s: 4, end_s: 6 },
  ] }] };
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(performance, "now").mockReturnValue(0);
  const player = scrollPlayer(source);
  const frame = (time: number) => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach(callback => callback(time));
    fireEvent.scroll(player.viewport);
  };
  player.viewport.scrollTop = 0;
  player.time(2);
  frame(125);
  const intermediate = player.viewport.scrollTop;
  expect(intermediate).toBeGreaterThan(0);
  frame(250);
  expect(player.viewport.scrollTop).toBeGreaterThan(intermediate);
  const lowerActiveRect = player.viewport.querySelectorAll(".pitch-note rect")[1];
  expect(player.viewport.scrollTop).toBe(Number(lowerActiveRect.getAttribute("y")) + 10 - 72);
  expect(player.browsing()).toBe(false);
  const centered = player.viewport.scrollTop;
  player.time(3.4);
  frame(300);
  expect(player.viewport.scrollTop).toBe(centered);
  player.time(2);
  frame(250);
  player.wheel(player.viewport.scrollLeft, centered + 5);
  player.end();
  frame(250);
  expect(player.viewport.scrollTop).toBe(centered + 5);
  player.wheel(player.viewport.scrollLeft, centered + 300);
  player.end();
  player.time(4.5);
  frame(500);
  expect(player.viewport.scrollTop).toBe(centered + 300);
  expect(screen.getByRole("button", { name: "Resume timeline auto-follow" })).toBeVisible();
  const lowRect = player.viewport.querySelectorAll(".pitch-note rect")[2];
  const lowTarget = Number(lowRect.getAttribute("y")) + 10 - 72;
  player.wheel(player.viewport.scrollLeft, lowTarget);
  expect(screen.getByRole("button", { name: "Resume timeline auto-follow" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Resume timeline auto-follow" }));
  frame(250);
  player.time(2);
  frame(250);
  expect(player.viewport.scrollTop).toBe(centered);
  fireEvent.click(screen.getByRole("checkbox", { name: "Follow playback" }));
  const disabled = player.viewport.scrollTop;
  player.time(4.5);
  frame(500);
  expect(player.viewport.scrollTop).toBe(disabled);
});

it.each(["Bass", "Bass + Vocals", "Drums + Bass + Vocals"])("follows vocals over %s and an instrument selection, holding through vocal rests", name => {
  const source = job();
  source.manifest!.push(...["bass", "bass-vocals", "drums-bass-vocals"].map(label => ({ label, filename: `${label}.mp3`, download_name: `${label}.mp3`, duration_s: 70, size_bytes: 1 })));
  const note = pitch.tracks[0].notes[0];
  source.pitch = { ...pitch, tracks: [
    { label: "vocals", notes: [{ ...note, midi: 80, start_s: 1, end_s: 3 }] },
    { label: "guitar", notes: [{ ...note, midi: 50, start_s: 1, end_s: 6 }] },
    { label: "bass", notes: [{ ...note, midi: 40, start_s: 1, end_s: 6 }] },
  ] };
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(performance, "now").mockReturnValue(0);
  const player = scrollPlayer(source);
  player.state.paused = true;
  const background = chooseBackground(name === "Bass" ? /^Bass \(pitch/ : name === "Bass + Vocals" ? /^Bass \+ Vocals/ : /^Drums \+ Bass \+ Vocals/);
  Object.defineProperty(background, "paused", { configurable: true, value: false });
  const vocalRect = player.viewport.querySelector(".pitch-note:not(.pitch-note-bass) rect")!;
  const vocalTarget = Number(vocalRect.getAttribute("y")) + 10 - 72;
  expect(player.viewport.querySelector(".pitch-note-bass")).not.toBeNull();
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "guitar" } });
  player.viewport.scrollTop = 0;
  background.currentTime = 2;
  fireEvent.timeUpdate(background);
  const frame = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(250)); };
  frame();
  expect(player.viewport.scrollTop).toBe(vocalTarget);
  background.currentTime = 4;
  fireEvent.timeUpdate(background);
  frame();
  expect(player.viewport.scrollTop).toBe(vocalTarget);
  expect(screen.getByRole("button", { name: name === "Bass" ? /^Bass \(pitch/ : name === "Bass + Vocals" ? /^Bass \+ Vocals/ : /^Drums \+ Bass \+ Vocals/ })).toHaveAttribute("aria-pressed", "true");
});

it("follows discrete vocal notes rather than a changing contour or simultaneous bass", () => {
  const source = job();
  const note = pitch.tracks[0].notes[0];
  source.pitch = { ...pitch, tracks: [
    { label: "vocals", notes: [{ ...note, midi: 60, start_s: 1, end_s: 3 }],
      contour: [{ time_s: 2, frequency_hz: 523.2511306, confidence: 0.9 }, { time_s: 2.2, frequency_hz: 659.255, confidence: 0.9 }] },
    { label: "bass", notes: [{ ...note, midi: 40, start_s: 1, end_s: 3 }] },
  ] };
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(performance, "now").mockReturnValue(0);
  const player = scrollPlayer(source);
  const noteY = Number(player.viewport.querySelector(".pitch-note rect")!.getAttribute("y"));
  player.viewport.scrollTop = 0;
  player.time(2);
  [...frames.values()].forEach(callback => callback(250));
  frames.clear();
  expect(player.viewport.scrollTop).toBeCloseTo(noteY + 10 - 72, 2);
  player.time(2.2);
  [...frames.values()].forEach(callback => callback(250));
  expect(player.viewport.scrollTop).toBeCloseTo(noteY + 10 - 72, 2);
});

it("holds the register when vocals have only contour samples and no notes", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [
    { label: "vocals", notes: [], contour: [{ time_s: 2, frequency_hz: 880, confidence: 0.9 }] },
    { label: "guitar", notes: [{ ...pitch.tracks[0].notes[0], midi: 40, start_s: 1, end_s: 3 }] },
  ] };
  const frame = animationFrames();
  const player = scrollPlayer(source);
  player.viewport.scrollTop = 180;
  player.time(2);
  frame();
  expect(player.viewport.scrollTop).toBe(180);
});

it("eases toward an upcoming note half a second before it starts without restarting the motion", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [{ ...pitch.tracks[0].notes[0], midi: 60, start_s: 3, end_s: 4 }] }] };
  vi.spyOn(performance, "now").mockReturnValue(0);
  const frame = animationFrames();
  const player = scrollPlayer(source);
  player.viewport.scrollTop = 0;
  player.time(2.49);
  frame(250);
  expect(player.viewport.scrollTop).toBe(0);
  player.time(2.5);
  frame(125);
  const intermediate = player.viewport.scrollTop;
  expect(intermediate).toBeGreaterThan(0);
  player.time(2.55);
  frame(250);
  expect(player.viewport.scrollTop).toBeGreaterThan(intermediate);
  const settled = player.viewport.scrollTop;
  player.time(3.1);
  frame(500);
  expect(player.viewport.scrollTop).toBe(settled);
});

it.each([
  ["top edge inside", "top", 0, false],
  ["top edge outside", "top", 1, true],
  ["bottom edge inside", "bottom", 0, false],
  ["bottom edge outside", "bottom", -1, true],
] as const)("only scrolls beyond the centered 90 percent zone: %s", (_name, edge, offset, moves) => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [{ ...pitch.tracks[0].notes[0], midi: 60, start_s: 1, end_s: 4 }] }] };
  vi.spyOn(performance, "now").mockReturnValue(0);
  const frame = animationFrames();
  const player = scrollPlayer(source);
  const rowTop = Number(player.viewport.querySelector(".pitch-note rect")!.getAttribute("y")) - 2;
  const usable = 144;
  const start = edge === "top" ? rowTop - usable * 0.05 + offset : rowTop + 24 - usable * 0.95 + offset;
  player.viewport.scrollTop = start;
  player.time(2);
  frame(250);
  if (moves) expect(player.viewport.scrollTop).not.toBe(start);
  else expect(player.viewport.scrollTop).toBe(start);
});

it("does not recenter for an upcoming pitch that remains comfortably visible", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [
    { ...pitch.tracks[0].notes[0], midi: 60, start_s: 1, end_s: 2 },
    { ...pitch.tracks[0].notes[0], midi: 62, start_s: 2, end_s: 3 },
  ] }] };
  const frame = animationFrames();
  const player = scrollPlayer(source);
  const rowTop = Number(player.viewport.querySelector(".pitch-note rect")!.getAttribute("y")) - 2;
  player.viewport.scrollTop = rowTop + 12 - 72;
  const start = player.viewport.scrollTop;
  player.time(1.6);
  frame(250);
  player.time(2.1);
  frame(500);
  expect(player.viewport.scrollTop).toBe(start);
});

it("does not anticipate while paused or follow a note beyond the active loop", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [{ ...pitch.tracks[0].notes[0], midi: 60, start_s: 2.6, end_s: 4 }] }] };
  const frame = animationFrames();
  const player = scrollPlayer(source);
  player.viewport.scrollTop = 0;
  player.state.paused = true;
  fireEvent.seeking(player.audio);
  player.time(2.3);
  frame(250);
  expect(player.viewport.scrollTop).toBe(0);
  player.state.paused = false;
  player.time(1.5);
  fireEvent.keyDown(screen.getByRole("slider", { name: "Pitch timeline position" }), { key: "ArrowRight", shiftKey: true });
  player.time(2.2);
  frame(500);
  expect(player.viewport.scrollTop).toBe(0);
});

it("scales the anticipatory window with the active media playback rate", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [{ ...pitch.tracks[0].notes[0], midi: 60, start_s: 3, end_s: 4 }] }] };
  vi.spyOn(performance, "now").mockReturnValue(0);
  const frame = animationFrames();
  const player = scrollPlayer(source);
  player.viewport.scrollTop = 0;
  player.time(2.2);
  frame(250);
  expect(player.viewport.scrollTop).toBe(0);
  player.audio.playbackRate = 2;
  player.time(2.2);
  frame(250);
  expect(player.viewport.scrollTop).toBeGreaterThan(0);
});

it("draws detected beats at output time across zoom, seeks, and backing changes", () => {
  const source = job();
  source.pitch = { ...pitch, beat_grid: { model: "fixture", beats: [
    { time_s: 1.25, is_downbeat: false, confidence: null },
    { time_s: 1.8, is_downbeat: true, confidence: 0.8 },
    { time_s: 2.6, is_downbeat: false, confidence: 0.4 },
  ] } };
  render(() => <PitchView job={source} />);
  const beats = () => [...document.querySelectorAll<SVGLineElement>(".pitch-svg .pitch-beat")];
  expect(beats().map(line => line.getAttribute("x1"))).toEqual(["125", "180", "260"]);
  expect(beats().map(line => line.classList.contains("pitch-beat-strong"))).toEqual([false, true, false]);
  expect(document.querySelectorAll(".pitch-words .pitch-beat-lane")).toHaveLength(3);
  fireEvent.input(screen.getByRole("slider", { name: "Melody zoom" }), { target: { value: "200" } });
  expect(beats().map(line => line.getAttribute("x1"))).toEqual(["250", "360", "520"]);
  const audio = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  audio.currentTime = 12.5;
  fireEvent.timeUpdate(audio);
  expect(beats()[0]).toHaveAttribute("x1", "250");
  const vocals = chooseBackground("Just vocals");
  expect(vocals.currentTime).toBe(10);
  expect(beats()[1]).toHaveAttribute("x1", "360");
  fireEvent.click(screen.getByRole("checkbox", { name: "Show beat grid" }));
  expect(beats()).toHaveLength(0);
  expect(document.querySelectorAll(".pitch-beat-lane")).toHaveLength(0);
});

it("keeps a real beat grid visible even when the selected vocal has no notes", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [{ label: "vocals", notes: [] }],
    beat_grid: { model: "fixture", beats: [{ time_s: 1, is_downbeat: true, confidence: null }] } };
  render(() => <PitchView job={source} />);
  expect(screen.getByText("No confident voiced notes detected in this stem.")).toBeVisible();
  expect(document.querySelectorAll(".pitch-beat-strong")).toHaveLength(1);
});

it("shows one vertical grid at a time while keeping timestamp labels and pitch rows", () => {
  const source = job();
  source.pitch = { ...pitch, beat_grid: { model: "fixture", beats: [
    { time_s: 1.2, is_downbeat: true, confidence: null },
    { time_s: 1.7, is_downbeat: false, confidence: null },
  ] } };
  render(() => <PitchView job={source} />);
  const ruler = screen.getByRole("slider", { name: "Pitch timeline position" });
  const labels = ruler.textContent;
  expect(document.querySelectorAll(".pitch-time-grid")).toHaveLength(0);
  expect(document.querySelectorAll(".pitch-svg .pitch-beat")).toHaveLength(2);
  expect(document.querySelectorAll(".pitch-svg .pitch-grid").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("checkbox", { name: "Show beat grid" }));
  expect(document.querySelectorAll(".pitch-time-grid").length).toBeGreaterThan(0);
  expect(document.querySelectorAll(".pitch-svg .pitch-beat")).toHaveLength(0);
  expect(ruler.textContent).toBe(labels);
});

it("enables the metronome beside the microphone and gates it on the active output clock", () => {
  const source = job();
  source.pitch = { ...pitch, beat_grid: { model: "fixture", beats: [{ time_s: 4, is_downbeat: true, confidence: null }] } };
  const context = { state: "running", currentTime: 0, resume: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined),
    createGain: () => ({ gain: { setValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() }) };
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  const tick = vi.spyOn(BeatMetronome.prototype, "tick").mockImplementation(() => {});
  const cancel = vi.spyOn(BeatMetronome.prototype, "cancel");
  const frame = animationFrames();
  const player = scrollPlayer(source);
  player.state.paused = true;
  const original = chooseBackground("Full song");
  Object.defineProperty(original, "paused", { configurable: true, value: false });
  const metronome = screen.getByRole("button", { name: "Metronome" });
  const mic = screen.getByRole("button", { name: "Start microphone pitch detection" });
  expect(metronome.compareDocumentPosition(mic) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(metronome);
  expect(metronome).toHaveAttribute("aria-pressed", "true");
  original.currentTime = 2.5;
  fireEvent.play(original);
  frame();
  expect(tick).not.toHaveBeenCalled();
  fireEvent.playing(original);
  frame();
  expect(tick).toHaveBeenLastCalledWith(2, 0.8, undefined);
  fireEvent.waiting(original);
  frame();
  expect(tick).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalled();
  fireEvent.playing(original);
  fireEvent.seeking(original);
  frame();
  expect(tick).toHaveBeenCalledTimes(1);
  fireEvent.seeked(original);
  frame();
  expect(tick).toHaveBeenCalledTimes(2);
  fireEvent.click(metronome);
  expect(context.close).toHaveBeenCalledOnce();
  expect(metronome).toHaveAttribute("aria-pressed", "false");
});

it("shows detected bar dots, flashes only while advancing, and adjusts metronome volume without moving playback", () => {
  const source = job();
  source.pitch = { ...pitch, beat_grid: { model: "fixture", beats: [1, 2, 3, 4, 5, 6, 7, 8].map(time_s => ({
    time_s, is_downbeat: time_s === 1 || time_s === 5 || time_s === 8, confidence: null,
  })) } };
  const level = vi.fn();
  const context = { state: "running", currentTime: 0, resume: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined),
    createGain: () => ({ gain: { setValueAtTime: level }, connect: vi.fn(), disconnect: vi.fn() }) };
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  vi.spyOn(BeatMetronome.prototype, "tick").mockImplementation(() => {});
  animationFrames();
  const player = scrollPlayer(source);
  const button = screen.getByRole("button", { name: "Metronome" });
  expect(screen.queryByRole("group", { name: "Metronome beat indicators" })).not.toBeInTheDocument();
  fireEvent.click(button);
  const indicators = screen.getByRole("group", { name: "Metronome beat indicators" });
  expect(within(indicators).getAllByRole("img")).toHaveLength(4);
  fireEvent.play(player.audio);
  fireEvent.playing(player.audio);
  player.time(2.02);
  expect(indicators.querySelectorAll('[data-active="true"]')).toHaveLength(1);
  expect(within(indicators).getByRole("img", { name: "Beat 2" })).toHaveAttribute("aria-current", "step");
  const volume = screen.getByRole("slider", { name: "Metronome volume" });
  fireEvent.input(volume, { target: { value: "150" } });
  expect(level).toHaveBeenLastCalledWith(1.5, 0);
  expect(player.audio.currentTime).toBe(2.02);
  expect(context.close).not.toHaveBeenCalled();
  fireEvent.waiting(player.audio);
  expect(indicators.querySelectorAll('[data-active="true"]')).toHaveLength(0);
  fireEvent.playing(player.audio);
  player.time(5.02);
  expect(within(indicators).getAllByRole("img")).toHaveLength(3);
  expect(within(indicators).getByRole("img", { name: "Strong beat 1" })).toHaveClass("pitch-metronome-dot-strong", "pitch-metronome-dot-active");
  player.state.paused = true;
  fireEvent.pause(player.audio);
  expect(indicators.querySelectorAll('[data-active="true"]')).toHaveLength(0);
  fireEvent.click(button);
  expect(screen.queryByRole("slider", { name: "Metronome volume" })).not.toBeInTheDocument();
  fireEvent.click(button);
  expect(screen.getByRole("slider", { name: "Metronome volume" })).toHaveValue("150");
  expect(level).toHaveBeenLastCalledWith(1.5, 0);
});

it("explains why the metronome is disabled without a detected beat grid", () => {
  render(() => <PitchView job={job()} />);
  expect(screen.getByRole("button", { name: "Metronome" })).toBeDisabled();
  expect(screen.getByText(/Beats are analyzed automatically for karaoke/)).toBeVisible();
});

it("keeps a paused manual vertical browse through source and track updates until explicit resume", () => {
  const source = job();
  source.manifest!.push(...["bass", "bass-vocals"].map(label => ({ label, filename: `${label}.mp3`, download_name: `${label}.mp3`, duration_s: 70, size_bytes: 1 })));
  const note = pitch.tracks[0].notes[0];
  source.pitch = { ...pitch, tracks: [
    { label: "vocals", notes: [{ ...note, midi: 80, start_s: 1, end_s: 3 }] },
    { label: "guitar", notes: [{ ...note, midi: 55, start_s: 1, end_s: 3 }] },
    { label: "bass", notes: [{ ...note, midi: 40, start_s: 1, end_s: 3 }] },
  ] };
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(performance, "now").mockReturnValue(0);
  const player = scrollPlayer(source);
  player.state.paused = true;
  const mixed = chooseBackground(/^Bass \+ Vocals/);
  mixed.currentTime = 2;
  fireEvent.timeUpdate(mixed);
  const y = Number(player.viewport.querySelector(".pitch-note:not(.pitch-note-bass) rect")!.getAttribute("y"));
  player.wheel(player.viewport.scrollLeft, y + 20);
  player.end();
  const manual = player.viewport.scrollTop;
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "guitar" } });
  const bass = chooseBackground(/^Bass \(pitch/);
  fireEvent.timeUpdate(bass);
  [...frames.values()].forEach(callback => callback(250));
  frames.clear();
  expect(player.viewport.scrollTop).toBe(manual);
  expect(screen.getByRole("button", { name: "Resume timeline auto-follow" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Resume timeline auto-follow" }));
  [...frames.values()].forEach(callback => callback(250));
  expect(player.viewport.scrollTop).toBe(y + 10 - 72);
  expect(bass.paused).toBe(true);
});

it("only follows a paused clock when a real seek is in progress", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(performance, "now").mockReturnValue(0);
  const player = scrollPlayer();
  player.state.paused = true;
  fireEvent.pause(player.audio);
  player.viewport.scrollTop = 0;
  player.time(1.5);
  expect(frames.size).toBe(0);
  fireEvent.seeking(player.audio);
  player.time(1.5);
  const pending = [...frames.values()];
  frames.clear();
  pending.forEach(callback => callback(250));
  expect(player.viewport.scrollTop).toBeGreaterThan(0);
});

it("reports real background and playback loading and clears it on completion, cancellation and buffering recovery", async () => {
  const player = keyboardPlayer();
  const start = Promise.withResolvers<void>();
  player.play.mockImplementationOnce(() => { player.state.paused = false; fireEvent.play(player.audio); return start.promise; });
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-busy", "true");
  fireEvent.waiting(player.audio);
  fireEvent.playing(player.audio);
  expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-busy", "false");
  start.resolve();
  await start.promise;
  fireEvent.waiting(player.audio);
  expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-busy", "true");
  fireEvent.pause(player.audio);
  expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-busy", "false");
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const controls = screen.getByRole("group", { name: "Pitch background audio" });
  expect(controls).toHaveAttribute("aria-busy", "true");
  expect(within(controls).getByRole("status")).toBeVisible();
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  fireEvent.error(candidate);
  expect(controls).toHaveAttribute("aria-busy", "false");
  expect(within(controls).queryByRole("status")).not.toBeInTheDocument();
});

it("does not let an interrupted play promise clear a later loading attempt", async () => {
  const player = keyboardPlayer();
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  player.play.mockImplementationOnce(() => { player.state.paused = false; fireEvent.play(player.audio); return first.promise; });
  player.play.mockImplementationOnce(() => { player.state.paused = false; fireEvent.play(player.audio); return second.promise; });
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.audio.pause();
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  first.resolve();
  await first.promise;
  expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-busy", "true");
  second.resolve();
  await second.promise;
  expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-busy", "false");
});

function chooseBackground(name: RegExp | string) {
  fireEvent.click(screen.getByRole("button", { name }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(candidate, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(candidate);
  fireEvent.seeked(candidate);
  fireEvent.canPlay(candidate);
  return candidate;
}
it("switches between compatible physical works and maps the original source clock", () => {
  const source = job();
  const instruments = { label: "instruments", filename: "i.mp3", download_name: "i.mp3", duration_s: 70, size_bytes: 1 };
  const refs: SongOutputRef[] = [
    { identity: "vocals", label: "vocals", display_name: "Vocals", work_id: 21, revision: "v1", manifest: source.manifest![0] },
    { identity: "instruments", label: "instruments", display_name: "Instruments", work_id: 22, revision: "i1", manifest: instruments },
  ];
  render(() => <KaraokePitchView job={source} outputs={refs} originalWorkId={99} />);
  const original = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  expect(original.getAttribute("src")).toContain("/jobs/99/original");
  original.currentTime = 12.5;
  const backing = chooseBackground(/Instruments/);
  expect(backing.getAttribute("src")).toContain("/jobs/22/results/instruments?revision=i1");
  expect(backing.currentTime).toBe(10);
  const vocal = chooseBackground("Just vocals");
  expect(vocal.getAttribute("src")).toContain("/jobs/21/results/vocals?revision=v1");
  expect(vocal.currentTime).toBe(10);
  expect(chooseBackground("Full song").currentTime).toBe(12.5);
});
it("keeps same-label outputs with different resolved identities available", () => {
  const source = job();
  const manifest = { label: "drums", filename: "d.mp3", download_name: "d.mp3", duration_s: 70, size_bytes: 1 };
  const refs: SongOutputRef[] = [
    { identity: "drums", label: "drums", display_name: "Drums", work_id: 21, revision: "plain", manifest },
    { identity: "drums:decrowded", label: "drums", display_name: "Decrowded drums", work_id: 22, revision: "clean", manifest },
  ];
  render(() => <KaraokePitchView job={source} outputs={refs} originalWorkId={99} />);
  const clean = chooseBackground("Decrowded drums");
  expect(clean.getAttribute("src")).toContain("/jobs/22/results/drums?revision=clean");
  const plain = chooseBackground(/Drums only/);
  expect(plain.getAttribute("src")).toContain("/jobs/21/results/drums?revision=plain");
});


it("reloads the selected physical backing when its revision changes without changing analysis", () => {
  const source = job();
  const manifest = { label: "instruments", filename: "i.mp3", download_name: "i.mp3", duration_s: 70, size_bytes: 1 };
  const [refs, setRefs] = createSignal<SongOutputRef[]>([{ identity: "instruments", label: "instruments", display_name: "Instruments", work_id: 22, revision: "old", manifest }]);
  render(() => <KaraokePitchView job={source} outputs={refs()} originalWorkId={99} />);
  const old = chooseBackground(/Instruments/);
  old.currentTime = 8;
  setRefs([{ ...refs()[0], revision: "new" }]);
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  expect(candidate.getAttribute("src")).toContain("/jobs/22/results/instruments?revision=new");
  Object.defineProperty(candidate, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(candidate);
  fireEvent.seeked(candidate);
  fireEvent.canPlay(candidate);
  expect(candidate.currentTime).toBe(8);
  expect(screen.getByRole("button", { name: /Instruments/ })).toHaveAttribute("aria-pressed", "true");
});


function withTimedLyrics(source: JobDTO): JobDTO {
  return { ...source, transcript: {
    status: "recognized", language: "en", timestamp_reference: "original", sections: [], segments: [],
    structure_model: null, timestamped_text: "", words: [{ text: "world", start_s: 1.25, end_s: 3.75, probability: null }],
    presentation_lines: [{ text: "world", source_kind: "segment", source_index: 0, canonical_line_index: null,
      onset_s: 1.25, end_s: 3.75, onset_source: "acoustic", words: [{ word_index: 0, token_index: 0 }] }],
  } };
}

it("places incomplete lyric lines at their real output bounds without duplicating complete word labels", async () => {
  const source = withTimedLyrics(job());
  source.transcript!.presentation_lines = [
    { text: "world rises", source_kind: "canonical", source_index: 0, canonical_line_index: 0,
      onset_s: 1.25, end_s: 3.75, onset_source: "acoustic", words: [{ word_index: 0, token_index: 0 }] },
    { text: "world beyond the sea", source_kind: "canonical", source_index: 1, canonical_line_index: 1,
      onset_s: 5, end_s: 10, onset_source: "acoustic", words: [] },
    { text: "Unknown words", source_kind: "canonical", source_index: 2, canonical_line_index: 2,
      onset_s: null, end_s: null, onset_source: "unknown", words: [] },
    { text: "Source clock fallback", source_kind: "segment", source_index: 3, canonical_line_index: null,
      onset_s: 15, end_s: 20, onset_source: "acoustic", words: [] },
  ];
  // A real measured word can straddle the line boundary and still cover the line.
  source.pitch = { ...pitch, words: [{ ...pitch.words[0], start_s: 0.9, end_s: 1.4 },
    { text: "rises", start_s: 2.4, end_s: 3.1, probability: null }, { text: "world", start_s: 4, end_s: 5, probability: null }] };
  source.lyric_pitch_lines = [
    { source_kind: "canonical", source_index: 0, canonical_line_index: 0, start_s: 1, end_s: 3,
      bounds_source: "acoustic", words: [], tracks: [] },
    { source_kind: "canonical", source_index: 1, canonical_line_index: 1, start_s: 4, end_s: 8,
      bounds_source: "acoustic", words: [], tracks: [] },
    { source_kind: "canonical", source_index: 2, canonical_line_index: 2, start_s: null, end_s: null,
      bounds_source: "unknown", words: [], tracks: [] },
    { source_kind: "segment", source_index: 999, canonical_line_index: null, start_s: 2, end_s: 3,
      bounds_source: "acoustic", words: [], tracks: [] },
  ];
  render(() => <PitchView job={source} />);
  const timeline = screen.getByRole("region", { name: "Scrollable vocal melody timeline" });
  const lines = within(timeline).getByLabelText("Timed lyric lines");
  const partial = within(lines).getByRole("button", { name: "world beyond the sea, lyric line" });
  expect(partial).toHaveStyle({ left: "454px", width: "400px" });
  expect(within(lines).getByRole("button", { name: "Source clock fallback, lyric line" }))
    .toHaveStyle({ left: "1254px", width: "400px" });
  expect(within(lines).queryByRole("button", { name: "world rises, lyric line" })).not.toBeInTheDocument();
  expect(within(lines).queryByRole("button", { name: "Unknown words, lyric line" })).not.toBeInTheDocument();
  expect(within(timeline).getAllByRole("button", { name: "world, approximate word timing" })).toHaveLength(2);
  fireEvent.pointerEnter(partial, { pointerType: "mouse" });
  expect(screen.getByRole("tooltip")).toHaveTextContent("world beyond the sea");
  await userEvent.click(partial);
  expect(document.querySelector<HTMLAudioElement>("audio:not([hidden])")!.currentTime).toBe(5);
});

it("shows a timed line even when there is no word-alignment lane", () => {
  const source = withTimedLyrics(job());
  source.pitch = { ...pitch, word_alignment: null, words: [] };
  source.transcript!.presentation_lines[0] = {
    text: "Only the line is known", source_kind: "segment", source_index: 0, canonical_line_index: null,
    onset_s: 5, end_s: 10, onset_source: "acoustic", words: [],
  };
  render(() => <PitchView job={source} />);
  const timeline = screen.getByRole("region", { name: "Scrollable vocal melody timeline" });
  expect(within(timeline).getByRole("button", { name: "Only the line is known, lyric line" }))
    .toHaveStyle({ left: "454px", width: "400px" });
  expect(within(timeline).queryByLabelText("Approximate sung words")).not.toBeInTheDocument();
});
it("pairs the selected compatible instrument and vocal works for timing practice at 75 percent gain", async () => {
  const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  const node = { connect: () => gain, disconnect: vi.fn() };
  vi.stubGlobal("AudioContext", vi.fn(function() { return {
    createGain: () => gain, createMediaElementSource: () => node, destination: {},
    resume: () => Promise.resolve(), close: () => Promise.resolve(),
  }; }));
  const source = withTimedLyrics(job());
  const manifest = { label: "instruments", filename: "i.mp3", download_name: "i.mp3", duration_s: 70, size_bytes: 1 };
  const refs: SongOutputRef[] = [
    { identity: "vocals", label: "vocals", display_name: "Vocals", work_id: 21, revision: "v1", manifest: source.manifest![0] },
    { identity: "instruments", label: "instruments", display_name: "Instruments", work_id: 22, revision: "i1", manifest },
  ];
  render(() => <KaraokePitchView job={source} outputs={refs} originalWorkId={99} />);
  fireEvent.click(screen.getByRole("button", { name: "Learn timings" }));
  const instruments = document.querySelector<HTMLAudioElement>(".pitch-view audio[hidden]")!;
  expect(instruments.getAttribute("src")).toContain("/jobs/22/results/instruments?revision=i1");
  Object.defineProperty(instruments, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(instruments);
  fireEvent.seeked(instruments);
  const vocal = document.querySelector<HTMLAudioElement>("body > audio[hidden]")!;
  expect(vocal.getAttribute("src")).toContain("/jobs/21/results/vocals?revision=v1");
  expect(gain.gain.value).toBe(0.75);
});

it("shows timing-practice play as loading until both audio sources finish starting", async () => {
  const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  const node = { connect: () => gain, disconnect: vi.fn() };
  vi.stubGlobal("AudioContext", vi.fn(function() { return {
    createGain: () => gain, createMediaElementSource: () => node, destination: {},
    resume: () => Promise.resolve(), close: () => Promise.resolve(),
  }; }));
  const source = withTimedLyrics(job());
  source.manifest!.push({ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 });
  keyboardPlayer(source);
  fireEvent.click(screen.getByRole("button", { name: "Learn timings" }));
  const dialog = screen.getByRole("dialog", { name: "Learn timings" });
  const vocal = document.querySelector<HTMLAudioElement>("body > audio[hidden]")!;
  Object.defineProperty(vocal, "readyState", { configurable: true, value: 4 });
  const instruments = document.querySelector<HTMLAudioElement>(".pitch-view audio[hidden]")!;
  Object.defineProperty(instruments, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(instruments);
  fireEvent.seeked(instruments);
  const play = within(dialog).getByRole("button", { name: "Play", exact: true });
  await waitFor(() => expect(play).toBeEnabled());
  const pending = Promise.withResolvers<void>();
  const start = vi.spyOn(TimingAudio.prototype, "play").mockReturnValue(pending.promise);
  fireEvent.click(play);
  expect(start).toHaveBeenCalledOnce();
  expect(play).toHaveAttribute("aria-busy", "true");
  fireEvent.playing(instruments);
  expect(play).toHaveAttribute("aria-busy", "true");
  pending.resolve();
  await pending.promise;
  await waitFor(() => expect(play).toHaveAttribute("aria-busy", "false"));
});

it.each(["public", "private"] as const)("keeps lyrics visible and disposes %s vocal practice on exit", async (availability) => {
  const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  const node = { connect: () => gain, disconnect: vi.fn() };
  vi.stubGlobal("AudioContext", vi.fn(function() { return {
    createGain: () => gain, createMediaElementSource: () => node, destination: {},
    resume: () => Promise.resolve(), close: () => Promise.resolve(),
  }; }));
  const source = withTimedLyrics(job());
  if (availability === "private") source.manifest = [];
  source.manifest!.push({ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 });
  const player = keyboardPlayer(source);
  player.time(1.5);
  fireEvent.click(screen.getByRole("button", { name: "Learn timings" }));
  const dialog = screen.getByRole("dialog", { name: "Learn timings" });
  expect(player.audio.paused).toBe(true);
  const vocal = document.querySelector<HTMLAudioElement>("body > audio[hidden]")!;
  Object.defineProperty(vocal, "readyState", { configurable: true, value: 4 });
  const instruments = document.querySelector<HTMLAudioElement>(".pitch-view audio[hidden]")!;
  Object.defineProperty(instruments, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(instruments);
  fireEvent.seeked(instruments);
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Play" })).toBeEnabled());
  const outputTime = availability === "private" ? 1.2 : 1.5;
  expect(instruments.currentTime).toBeCloseTo(outputTime);
  expect(vocal.currentTime).toBeCloseTo(outputTime);
  expect(within(dialog).getByRole("group", { name: "Current lyrics" })).toHaveTextContent("world");
  const less = within(dialog).getByRole("button", { name: "Less hints" });
  for (const label of ["80% vocals", "60% vocals", "40% vocals", "20% vocals", "Vocals off"]) {
    fireEvent.click(less);
    expect(within(dialog).getByText(label)).toBeVisible();
    expect(within(dialog).getByRole("group", { name: "Current lyrics" })).toHaveTextContent("world");
  }
  expect(less).toBeDisabled();
  expect(within(dialog).getByRole("group", { name: "Current lyrics" })).toHaveTextContent("world");
  fireEvent.click(within(dialog).getByRole("button", { name: "More hints" }));
  expect(within(dialog).getByText("20% vocals")).toBeVisible();
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" }));
  expect(vocal.isConnected).toBe(false);
  expect(screen.getByRole("button", { name: /^Instruments/ })).toHaveAttribute("aria-pressed", "true");
});

it("makes timing practice available only when both real stem sources exist", () => {
  const source = job();
  source.manifest = [{ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 }];
  source.has_pitch_vocals = false;
  const [current, setCurrent] = createSignal(source);
  render(() => <PitchView job={current()} />);
  const start = screen.getByRole("button", { name: "Learn timings" });
  expect(start).toBeDisabled();
  expect(screen.getByText(/Timing practice needs both instruments and vocals/)).toBeVisible();
  fireEvent.click(start);
  expect(screen.queryByRole("dialog", { name: "Learn timings" })).not.toBeInTheDocument();
  setCurrent({ ...source, has_pitch_vocals: true });
  expect(start).toBeDisabled();
  expect(screen.getByText("Timed lyric lines are required for timing practice.")).toBeVisible();
  setCurrent(withTimedLyrics({ ...source, has_pitch_vocals: true }));
  expect(start).toBeEnabled();
});

it("never lets a vocal source keep playing while instruments load for singing practice", async () => {
  const source = job();
  source.manifest!.push({ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 });
  const player = keyboardPlayer(source);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(10);
  fireEvent.click(screen.getByRole("button", { name: "Lyrics learning mode" }));
  const dialog = screen.getByRole("dialog", { name: "Lyrics learning mode" });
  expect(player.audio.paused).toBe(true);
  expect(within(dialog).getByRole("button", { name: "Play" })).toBeDisabled();
  expect(within(dialog).getByRole("slider", { name: "Karaoke playback position" })).toBeDisabled();
  const instruments = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(instruments, "readyState", { configurable: true, value: 4 });
  let paused = true;
  Object.defineProperty(instruments, "paused", { configurable: true, get: () => paused });
  const started = Promise.withResolvers<void>();
  const play = vi.spyOn(instruments, "play").mockImplementation(() => {
    paused = false;
    fireEvent.play(instruments);
    return started.promise;
  });
  fireEvent.loadedMetadata(instruments);
  expect(instruments.currentTime).toBe(10);
  expect(player.audio.paused).toBe(true);
  fireEvent.seeked(instruments);
  expect(play).toHaveBeenCalledOnce();
  started.resolve();
  await started.promise;
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Pause" })).toBeEnabled());
  expect(player.audio.paused).toBe(true);
  expect(within(dialog).queryByRole("group", { name: "Pitch background audio" })).not.toBeInTheDocument();
  expect(within(dialog).queryByRole("button", { name: "Pitches" })).not.toBeInTheDocument();
  const less = within(dialog).getByRole("button", { name: "Less hints" });
  const more = within(dialog).getByRole("button", { name: "More hints" });
  expect(more).toBeDisabled();
  fireEvent.click(less);
  fireEvent.click(less);
  fireEvent.click(less);
  expect(less).toBeDisabled();
  expect(within(dialog).getByRole("group", { name: "Current lyrics" }).textContent).toMatch(/^[•\s]+$/u);
  expect(instruments.currentTime).toBe(10);
  fireEvent.click(more);
  expect(within(dialog).getByRole("group", { name: "Current lyrics" })).not.toHaveTextContent("world");
});

it("opens singing practice paused at the same output time and retains instruments on exit", () => {
  const source = job();
  source.manifest!.push({ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 });
  const player = keyboardPlayer(source);
  player.time(10);
  fireEvent.click(screen.getByRole("button", { name: "Lyrics learning mode" }));
  const dialog = screen.getByRole("dialog", { name: "Lyrics learning mode" });
  const instruments = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(instruments, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(instruments);
  fireEvent.seeked(instruments);
  expect(instruments.currentTime).toBe(10);
  expect(instruments.paused).toBe(true);
  expect(within(dialog).getByRole("button", { name: "Play" })).toBeEnabled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" }));
  expect(screen.getByRole("button", { name: /^Instruments/ })).toHaveAttribute("aria-pressed", "true");
  expect(instruments.currentTime).toBe(10);
});

it("keeps the old source paused if singing preparation fails or is cancelled", () => {
  const source = job();
  source.manifest!.push({ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 });
  const player = keyboardPlayer(source);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "Lyrics learning mode" }));
  const dialog = screen.getByRole("dialog", { name: "Lyrics learning mode" });
  fireEvent.error(document.querySelector<HTMLAudioElement>("audio[hidden]")!);
  expect(within(dialog).getByRole("alert")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Play" })).toBeDisabled();
  fireEvent.keyDown(dialog, { key: " " });
  expect(player.audio.paused).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" }));
  expect(player.audio.paused).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Lyrics learning mode" }));
  const pending = screen.getByRole("dialog", { name: "Lyrics learning mode" });
  fireEvent.click(within(pending).getByRole("button", { name: "Exit karaoke fullscreen" }));
  expect(player.audio.paused).toBe(true);
});

it("does not switch back to vocals if an earlier recovery finishes during singing preparation", async () => {
  const source = job();
  source.has_pitch_vocals = false;
  source.manifest = [{ label: "instruments", filename: "instruments.mp3", download_name: "instruments.mp3", duration_s: 70, size_bytes: 100 }];
  const recovery = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", vi.fn(() => recovery.promise));
  render(() => <PitchView job={source} />);
  const original = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  fireEvent.click(screen.getByRole("button", { name: "Recover cached vocals" }));
  fireEvent.click(screen.getByRole("button", { name: "Lyrics learning mode" }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  expect(candidate.getAttribute("src")).toContain("/results/instruments");
  recovery.resolve(new Response(null, { status: 204 }));
  await recovery.promise;
  await Promise.resolve();
  await waitFor(() => expect(screen.getByRole("dialog", { name: "Lyrics learning mode" })).toBeVisible());
  expect(candidate.getAttribute("src")).toContain("/results/instruments");
  expect(original.paused).toBe(true);
});

it("does not offer singing practice without an instruments output and removes pitches in normal fullscreen", () => {
  const player = keyboardPlayer();
  expect(screen.getByRole("button", { name: "Lyrics learning mode" })).toBeDisabled();
  expect(screen.getByText(/Instruments are unavailable/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Pitches" }));
  player.time(1.5);
  fireEvent.click(screen.getByRole("button", { name: "Open karaoke fullscreen" }));
  const dialog = screen.getByRole("dialog", { name: "Karaoke fullscreen" });
  expect(within(dialog).queryByRole("button", { name: "Pitches" })).not.toBeInTheDocument();
  expect(within(dialog).queryByRole("group", { name: "Reference pitch controls" })).not.toBeInTheDocument();
  expect(within(dialog).queryByRole("button", { name: /reference pitch/i })).not.toBeInTheDocument();
  expect(within(dialog).getByRole("group", { name: "Current lyrics" })).toHaveTextContent("world");
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" }));
  expect(screen.getByRole("button", { name: "Pitches" })).toHaveAttribute("aria-pressed", "true");
});

it("shares the existing playback and output-time seek with the fullscreen reader", async () => {
  const player = keyboardPlayer();
  player.audio.currentTime = 10;
  fireEvent.timeUpdate(player.audio);
  const open = screen.getByRole("button", { name: "Open karaoke fullscreen" });
  open.focus();
  fireEvent.click(open);
  const dialog = screen.getByRole("dialog", { name: "Karaoke fullscreen" });
  expect(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" })).toHaveFocus();
  expect(within(dialog).getByRole("group", { name: "Current lyrics" })).toHaveTextContent("world");
  fireEvent.input(within(dialog).getByRole("slider", { name: "Karaoke playback position" }), { target: { value: "20" } });
  expect(player.audio.currentTime).toBe(20);
  fireEvent.click(within(dialog).getByRole("button", { name: "Back 5 seconds" }));
  expect(player.audio.currentTime).toBe(15);
  fireEvent.click(within(dialog).getByRole("button", { name: "Play" }));
  expect(player.play).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(within(dialog).getByRole("region", { name: "Current karaoke line" }), { key: " " });
  expect(player.state.paused).toBe(true);
  fireEvent.keyDown(dialog, { key: "Escape" });
  await Promise.resolve();
  expect(screen.queryByRole("dialog", { name: "Karaoke fullscreen" })).not.toBeInTheDocument();
  expect(open).toHaveFocus();
  expect(document.querySelector("audio:not([hidden])")).toBe(player.audio);
  expect(player.audio.currentTime).toBe(15);
});

it("uses the active media clock for fullscreen seek while lyrics stay on the output clock", () => {
  render(() => <PitchView job={job()} />);
  const original = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  Object.defineProperty(original, "duration", { configurable: true, value: 87.5 });
  original.currentTime = 2.5;
  fireEvent.loadedMetadata(original);
  fireEvent.timeUpdate(original);
  fireEvent.click(screen.getByRole("button", { name: "Open karaoke fullscreen" }));
  const dialog = screen.getByRole("dialog", { name: "Karaoke fullscreen" });
  const slider = within(dialog).getByRole("slider", { name: "Karaoke playback position" });
  expect(slider).toHaveValue("2.5");
  expect(slider).toHaveAttribute("max", "87.5");
  expect(within(dialog).getByText("world", { exact: true })).toHaveAttribute("aria-current", "true");
  fireEvent.input(slider, { target: { value: "5" } });
  expect(original.currentTime).toBe(5);
  expect(within(dialog).getByText("world", { exact: true })).toHaveAttribute("data-state", "complete");
  fireEvent.input(slider, { target: { value: "10" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Back 5 seconds" }));
  expect(original.currentTime).toBe(5);
  expect(slider).toHaveValue("5");
  fireEvent.click(within(dialog).getByRole("button", { name: "Just vocals" }));
  const vocals = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperties(vocals, { readyState: { configurable: true, value: 4 }, duration: { configurable: true, value: 70 } });
  fireEvent.loadedMetadata(vocals);
  fireEvent.seeked(vocals);
  fireEvent.canPlay(vocals);
  expect(vocals.currentTime).toBe(4);
  expect(slider).toHaveValue("4");
  expect(slider).toHaveAttribute("max", "70");
  fireEvent.input(slider, { target: { value: "10" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Back 5 seconds" }));
  expect(vocals.currentTime).toBe(5);
  expect(slider).toHaveValue("5");
});

it("bounds shared lyric font controls across inline and fullscreen readers", () => {
  render(() => <PitchView job={job()} />);
  const smaller = screen.getByRole("button", { name: "Smaller lyrics" });
  expect(screen.getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 2");
  for (let index = 0; index < 5; index++) fireEvent.click(smaller);
  expect(smaller).toBeDisabled();
  expect(screen.getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 0.75");
  fireEvent.click(screen.getByRole("button", { name: "Open karaoke fullscreen" }));
  const dialog = screen.getByRole("dialog", { name: "Karaoke fullscreen" });
  const larger = within(dialog).getByRole("button", { name: "Larger lyrics" });
  for (let index = 0; index < 5; index++) fireEvent.click(larger);
  expect(larger).toBeDisabled();
  expect(within(dialog).getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 2");
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" }));
  const inlineLarger = screen.getByRole("button", { name: "Larger lyrics" });
  for (let index = 0; index < 8; index++) fireEvent.click(inlineLarger);
  expect(inlineLarger).toBeDisabled();
  expect(screen.getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 4");
});

it("keeps an explicitly adjusted inline lyric size when fullscreen opens and closes", () => {
  render(() => <PitchView job={job()} />);
  fireEvent.click(screen.getByRole("button", { name: "Smaller lyrics" }));
  expect(screen.getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 1.75");
  fireEvent.click(screen.getByRole("button", { name: "Open karaoke fullscreen" }));
  const dialog = screen.getByRole("dialog", { name: "Karaoke fullscreen" });
  expect(within(dialog).getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 1.75");
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit karaoke fullscreen" }));
  expect(screen.getByRole("region", { name: "Current karaoke line" })).toHaveStyle("--karaoke-scale: 1.75");
});

it("moves the timeline to a native media seek while preserving browsing and follow preference", () => {
  const player = scrollPlayer();
  player.state.paused = true;
  player.wheel(3000);
  player.end();
  const follow = screen.getByRole("checkbox", { name: "Follow playback" });
  fireEvent.click(follow);
  player.audio.currentTime = 25;
  fireEvent.seeking(player.audio);
  fireEvent.seeked(player.audio);
  expect(player.viewport.scrollLeft).toBeGreaterThan(2000);
  expect(player.viewport.scrollLeft).toBeLessThan(2554);
  expect(follow).not.toBeChecked();
  fireEvent.click(follow);
  expect(player.browsing()).toBe(true);
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "25");
});

it("does not recenter a browsed viewport when an in-app word seeks to the already-current time", () => {
  const player = scrollPlayer();
  player.state.paused = true;
  player.time(1);
  player.wheel(800);
  player.end();
  const word = screen.getByRole("button", { name: /^world,/ });
  fireEvent.click(word);
  fireEvent.seeking(player.audio);
  fireEvent.timeUpdate(player.audio);
  fireEvent.seeked(player.audio);
  expect(player.viewport.scrollLeft).toBe(800);
  expect(player.browsing()).toBe(true);
  expect(screen.getByRole("tooltip")).toHaveTextContent("world");
});

it("toggles playback after clicking or selecting karaoke text without overriding interactive controls", () => {
  const player = keyboardPlayer();
  player.time(1.5);
  const reader = screen.getByRole("region", { name: "Current karaoke line" });
  fireEvent.click(reader);
  expect(reader).toHaveFocus();
  const range = document.createRange();
  range.selectNodeContents(reader);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.keyDown(reader, { key: " " });
  expect(player.audio.paused).toBe(false);
  fireEvent.keyDown(reader, { key: " ", repeat: true });
  expect(player.audio.paused).toBe(false);
  fireEvent.keyDown(reader, { key: " " });
  expect(player.audio.paused).toBe(true);
  window.getSelection()!.removeAllRanges();
});

it("keeps the playing source selected while another loads, and preserves it on failure", async () => {
  const player = keyboardPlayer();
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(10);
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  expect(player.audio.paused).toBe(false);
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.error(candidate);
  expect(player.audio.paused).toBe(false);
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("alert")).toBeVisible();
});

it("keeps the current playback when a shorter background cannot reach its position", () => {
  const player = keyboardPlayer();
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(10);
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperties(candidate, {
    readyState: { configurable: true, value: 4 },
    duration: { configurable: true, value: 5 },
  });
  fireEvent.loadedMetadata(candidate);
  expect(player.audio.paused).toBe(false);
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("alert")).toBeVisible();
});

it("ignores stale source events after rapid choices and commits only a ready aligned source", async () => {
  const source = job();
  source.manifest!.push({ label: "drums", filename: "drums.mp3", download_name: "drums.mp3", duration_s: 70, size_bytes: 100 });
  const player = keyboardPlayer(source);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(8);
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const stale = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  fireEvent.click(screen.getByRole("button", { name: /Drums only/ }));
  const drums = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  fireEvent.error(stale);
  expect(player.audio.paused).toBe(false);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  Object.defineProperty(drums, "readyState", { configurable: true, value: 4 });
  let candidatePaused = true;
  Object.defineProperty(drums, "paused", { configurable: true, get: () => candidatePaused });
  const started = Promise.withResolvers<void>();
  vi.spyOn(drums, "play").mockImplementation(() => {
    candidatePaused = false;
    player.audio.pause(); // App's capture-phase exclusivity guard.
    fireEvent.play(drums);
    return started.promise;
  });
  fireEvent.loadedMetadata(drums);
  expect(drums.currentTime).toBe(8);
  expect(player.audio.paused).toBe(false);
  fireEvent.seeked(drums);
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  started.resolve();
  await started.promise;
  expect(screen.getByRole("button", { name: /Drums only/ })).toHaveAttribute("aria-pressed", "true");
  expect(drums.paused).toBe(false);
});

it("restores the old playing source if a second choice interrupts candidate play", async () => {
  const source = job();
  source.manifest!.push({ label: "drums", filename: "drums.mp3", download_name: "drums.mp3", duration_s: 70, size_bytes: 100 });
  const player = keyboardPlayer(source);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(8);
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(candidate, "readyState", { configurable: true, value: 4 });
  const attempt = Promise.withResolvers<void>();
  vi.spyOn(candidate, "play").mockImplementation(() => { player.audio.pause(); return attempt.promise; });
  fireEvent.loadedMetadata(candidate);
  fireEvent.seeked(candidate);
  expect(player.audio.paused).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /Drums only/ }));
  expect(player.audio.paused).toBe(false);
  expect(player.play).toHaveBeenCalledTimes(2);
  attempt.reject(new DOMException("superseded", "AbortError"));
  await attempt.promise.catch(() => {});
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("never resumes an interrupted source after another app player has taken over and stopped", async () => {
  const player = keyboardPlayer();
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(8);
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(candidate, "readyState", { configurable: true, value: 4 });
  const attempt = Promise.withResolvers<void>();
  vi.spyOn(candidate, "play").mockImplementation(() => { player.audio.pause(); return attempt.promise; });
  fireEvent.loadedMetadata(candidate);
  fireEvent.seeked(candidate);
  const other = document.createElement("audio");
  document.body.append(other);
  try {
    let otherPaused = false;
    Object.defineProperty(other, "paused", { configurable: true, get: () => otherPaused });
    fireEvent.play(other);
    otherPaused = true;
    fireEvent.pause(other);
    attempt.reject(new DOMException("old load failed", "NotSupportedError"));
    await attempt.promise.catch(() => {});
    expect(player.audio.paused).toBe(true);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  } finally {
    other.remove();
  }
});

it("stops active media on unmount and never resumes after a pending handoff rejects", async () => {
  const player = keyboardPlayer();
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  player.time(8);
  fireEvent.click(screen.getByRole("button", { name: "Full song" }));
  const candidate = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(candidate, "readyState", { configurable: true, value: 4 });
  const attempt = Promise.withResolvers<void>();
  vi.spyOn(candidate, "play").mockImplementation(() => { player.audio.pause(); return attempt.promise; });
  fireEvent.loadedMetadata(candidate);
  fireEvent.seeked(candidate);
  player.unmount();
  attempt.reject(new DOMException("cancelled on logout", "AbortError"));
  await attempt.promise.catch(() => {});
  expect(player.audio.paused).toBe(true);
  expect(player.audio.hasAttribute("src")).toBe(false);
  expect(player.play).toHaveBeenCalledTimes(1);
});

it.each(["viewport", "ruler"])("toggles native playback with focused %s Space without repeating or arming browsing", targetName => {
  const frame = animationFrames();
  const player = keyboardPlayer();
  const target = targetName === "viewport" ? player.viewport : screen.getByRole("slider", { name: "Pitch timeline position" });
  fireEvent.keyDown(target, { key: " " });
  expect(player.audio.paused).toBe(false);
  fireEvent.keyDown(target, { key: " ", repeat: true });
  expect(player.audio.paused).toBe(false);
  player.audio.currentTime = 5;
  frame();
  expect(player.viewport.scrollLeft).toBeGreaterThan(0);
  fireEvent.keyUp(target, { key: " " });
  fireEvent.keyDown(target, { key: " " });
  expect(player.audio.paused).toBe(true);
  player.audio.currentTime = 6;
  frame();
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "5");
});

it("keeps a browsed view fixed when Space restarts and pauses playback", () => {
  const frame = animationFrames();
  const player = keyboardPlayer();
  player.time(5);
  player.wheel(3000);
  player.end();
  fireEvent.keyDown(player.viewport, { key: " " });
  expect(player.audio.paused).toBe(false);
  player.audio.currentTime = 9;
  frame();
  expect(player.viewport.scrollLeft).toBe(3000);
  fireEvent.keyUp(player.viewport, { key: " " });
  fireEvent.keyDown(player.viewport, { key: " " });
  expect(player.audio.paused).toBe(true);
  expect(player.viewport.scrollLeft).toBe(3000);
});

it("leaves note/word Space activation and composing or modified Space to their existing owners", async () => {
  const player = keyboardPlayer();
  for (const target of [player.viewport, screen.getByRole("slider", { name: "Pitch timeline position" })]) {
    for (const modifier of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true, ...modifier });
      fireEvent(target, event);
      expect(player.audio.paused).toBe(true);
      expect(event.defaultPrevented).toBe(false);
    }
  }
  const note = document.querySelectorAll<SVGGElement>(".pitch-note")[1];
  fireEvent.keyDown(note, { key: " " });
  expect(player.audio.currentTime).toBe(2);
  expect(player.audio.paused).toBe(true);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("D#4");
  const word = screen.getByRole("button", { name: /^world,/ });
  word.focus();
  await userEvent.keyboard("[Space]");
  expect(player.audio.currentTime).toBe(1);
  expect(player.audio.paused).toBe(true);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("world");
});

it.each(["keyboard pause", "external pause", "restart", "source change"])("does not report interrupted pending playback after %s", async interruption => {
  const player = keyboardPlayer();
  const pending = Promise.withResolvers<void>();
  player.play.mockImplementationOnce(() => { player.state.paused = false; fireEvent.play(player.audio); return pending.promise; });
  vi.spyOn(player.audio, "load").mockImplementation(() => { player.state.paused = true; fireEvent.emptied(player.audio); });
  fireEvent.keyDown(player.viewport, { key: " " });
  expect(player.audio.paused).toBe(false);
  if (interruption === "keyboard pause" || interruption === "restart") {
    fireEvent.keyUp(player.viewport, { key: " " });
    fireEvent.keyDown(player.viewport, { key: " " });
    if (interruption === "restart") {
      fireEvent.keyUp(player.viewport, { key: " " });
      fireEvent.keyDown(player.viewport, { key: " " });
    }
  } else if (interruption === "external pause") player.audio.pause();
  else { player.audio.pause(); chooseBackground("Full song"); }
  pending.reject(new DOMException("The old playback attempt ended.", interruption === "source change" ? "NotSupportedError" : "AbortError"));
  await pending.promise.catch(() => {});
  expect(player.audio.paused).toBe(interruption !== "restart");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each(["NotAllowedError", "NotSupportedError"])("shows a current %s until playback actually restarts", async name => {
  const player = keyboardPlayer();
  const message = `Media refused playback: ${name}`;
  player.play.mockRejectedValueOnce(new DOMException(message, name));
  fireEvent.keyDown(player.viewport, { key: " " });
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(player.audio.paused).toBe(true);
  fireEvent.loadedMetadata(player.audio);
  expect(screen.getByRole("alert")).toBeVisible();
  fireEvent.keyUp(player.viewport, { key: " " });
  fireEvent.keyDown(player.viewport, { key: " " });
  expect(player.audio.paused).toBe(false);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("keeps the transport action synchronized with native playback, external pause, ending and source changes", async () => {
  const player = keyboardPlayer();
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  expect(player.audio.paused).toBe(false);
  expect(screen.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  player.audio.pause();
  const playButton = screen.getByRole("button", { name: "Play", exact: true });
  playButton.focus();
  await userEvent.keyboard("[Space]");
  expect(player.audio.paused).toBe(false);
  const pauseButton = screen.getByRole("button", { name: "Pause", exact: true });
  pauseButton.focus();
  await userEvent.keyboard("[Enter]");
  expect(player.audio.paused).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  Object.defineProperty(player.audio, "ended", { configurable: true, value: true });
  fireEvent.ended(player.audio);
  expect(screen.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  Object.defineProperty(player.audio, "ended", { configurable: true, value: false });
  player.audio.pause();
  chooseBackground("Full song");
  expect(screen.getByRole("button", { name: "Full song" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
});

it("does not advertise pause before native playback starts and exposes a rejected button play", async () => {
  const player = keyboardPlayer();
  const pending = Promise.withResolvers<void>();
  player.play.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  expect(player.audio.paused).toBe(true);
  expect(screen.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  pending.reject(new DOMException("Permission denied by the media device.", "NotAllowedError"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Permission denied by the media device.");
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  expect(player.audio.paused).toBe(false);
  expect(screen.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("disables playback when neither original nor a listening reference exists", () => {
  const source = job();
  source.has_original = false;
  source.has_pitch_vocals = false;
  source.manifest = [];
  render(() => <PitchView job={source} />);
  expect(screen.getByRole("button", { name: "Play", exact: true })).toBeDisabled();
});

it("preserves numeric lyrics without appended counts while selecting every associated note", () => {
  const source = job();
  source.pitch = { ...pitch, words: [{ ...pitch.words[0], start_s: 0.75, text: "99" }] };
  render(() => <PitchView job={source} />);
  const word = screen.getByRole("button", { name: /^99,/ });
  expect(word).toHaveTextContent(/^99$/);
  expect(word.getAttribute("aria-label")?.match(/\d+/g)).toEqual(["99"]);
  fireEvent.click(word);
  expect(document.querySelector("audio")!.currentTime).toBe(1.25);
  expect(document.querySelectorAll(".pitch-note-selected")).toHaveLength(2);
  expect(document.querySelector(".pitch-selection")!.textContent?.match(/\d+/g)).toEqual(["99"]);
  expect(screen.getByRole("tooltip")).toHaveTextContent(/^99$/);
});

it("updates karaoke pitches and piano highlights from the selected vocal track, not the background", () => {
  const player = keyboardPlayer();
  player.time(1.5);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  const current = screen.getByRole("group", { name: "Current lyrics" });
  expect(current.querySelector(".timeline-karaoke-pitches")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Pitches", exact: true }));
  expect(current.querySelector(".timeline-karaoke-pitches")).toHaveTextContent("C#4 D#4");
  expect(screen.getByRole("button", { name: "Piano C#4" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "backing" } });
  expect(current.querySelector(".timeline-karaoke-pitches")).toBeNull();
  expect(screen.getByRole("button", { name: "Piano C#4" })).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
});

it("keeps all vocal tracks' piano range while highlighting only the selected track", () => {
  const source = job();
  const low = { ...pitch.tracks[0].notes[0], midi: 36, note: "C2", frequency_hz: 65.4, word_indices: [] };
  source.pitch = { ...pitch, tracks: [pitch.tracks[0], { label: "backing", notes: [low] }] };
  const player = keyboardPlayer(source);
  player.time(1.5);
  fireEvent.click(screen.getByRole("button", { name: "Play", exact: true }));
  expect(screen.getByRole("button", { name: "Piano C2" })).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "Piano C#4" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "backing" } });
  expect(screen.getByRole("button", { name: "Piano C2" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Piano C#4" })).toHaveAttribute("aria-pressed", "false");
});

it.each([["instruments", /Instruments/], ["drums", /Drums only/], ["drums-vocals", /Drums \+ Vocals/], ["drums-bass-vocals", /Drums \+ Bass \+ Vocals/]])(
  "plays generated %s on the output clock without changing the analyzed voice", (label, name) => {
    const source = job();
    source.manifest!.push({ label: label as string, filename: `${label}.mp3`, download_name: `${label}.mp3`, duration_s: 70, size_bytes: 100 });
    render(() => <PitchView job={source} />);
    const song = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
    song.volume = 0.4;
    song.currentTime = 12.5;
    fireEvent.timeUpdate(song);
    const output = chooseBackground(name);
    expect(output.currentTime).toBe(10);
    expect(output.paused).toBe(true);
    expect(output.volume).toBe(0.4);
    expect(screen.getByLabelText("Pitch vocal stem")).toHaveValue("vocals");
    fireEvent.click(screen.getByRole("button", { name: "Forward 5 seconds", exact: true }));
    expect(output.currentTime).toBe(15);
    const original = chooseBackground("Full song");
    expect(original.currentTime).toBe(18.75);
    expect(original.paused).toBe(true);
  },
);

it("offers a synchronized three-stem mix for same-generation legacy outputs only", () => {
  const source = job();
  const manifest = (label: string) => ({ label, filename: `${label}.mp3`, download_name: `${label}.mp3`, duration_s: 70, size_bytes: 1 });
  const refs: SongOutputRef[] = ["drums", "bass", "vocals"].map(label => ({
    identity: label, label, display_name: label, work_id: 22, revision: "r1", manifest: manifest(label),
  }));
  const rendered = render(() => <KaraokePitchView job={source} outputs={refs} originalWorkId={99} />);
  const mix = chooseBackground("Drums + Bass + Vocals");
  expect(mix.getAttribute("src")).toContain("/jobs/22/results/drums-bass-vocals?revision=r1");
  rendered.unmount();
  refs[1] = { ...refs[1], work_id: 23 };
  render(() => <KaraokePitchView job={source} outputs={refs} originalWorkId={99} />);
  expect(screen.getByRole("button", { name: "Drums + Bass + Vocals" })).toBeDisabled();
});

it("overlays bass only for bass backgrounds and uses each output's own revision", () => {
  const source = job();
  source.pitch = { ...pitch, tracks: [...pitch.tracks, { label: "bass", notes: [
    { ...pitch.tracks[0].notes[0], midi: 40, note: "E2", frequency_hz: 82.4, cents: null, confidence: null, word_indices: [] },
  ] }] };
  const manifest = (label: string) => ({ label, filename: `${label}.mp3`, download_name: `${label}.mp3`, duration_s: 70, size_bytes: 1 });
  const refs: SongOutputRef[] = [
    { identity: "bass", label: "bass", display_name: "Bass", work_id: 22, revision: "bass-r1", manifest: manifest("bass") },
    { identity: "mix:bass,vocals", label: "bass-vocals", display_name: "Bass + Vocals", work_id: 23, revision: "mix-r2", manifest: manifest("bass-vocals") },
  ];
  render(() => <KaraokePitchView job={source} outputs={refs} originalWorkId={99} />);
  expect(document.querySelector(".pitch-note-bass")).toBeNull();
  expect(within(screen.getByLabelText("Pitch vocal stem")).queryByRole("option", { name: "bass" })).toBeNull();
  const bass = chooseBackground(/^Bass \(pitch/);
  expect(bass.getAttribute("src")).toContain("/jobs/22/results/bass?revision=bass-r1");
  expect(document.querySelectorAll(".pitch-note-bass")).toHaveLength(1);
  expect(screen.getByText("Bass notes")).toBeInTheDocument();
  const bassNote = screen.getByRole("button", { name: /^Bass: E2/ });
  expect(bassNote).not.toHaveClass("pitch-note-unverified");
  expect(bassNote).not.toHaveAttribute("aria-label", expect.stringContaining("unverified"));
  fireEvent.click(bassNote);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("Bass · E2 · 82.4 Hz nominal");
  const mix = chooseBackground(/^Bass \+ Vocals/);
  expect(mix.getAttribute("src")).toContain("/jobs/23/results/bass-vocals?revision=mix-r2");
  expect(document.querySelectorAll(".pitch-note-bass")).toHaveLength(1);
  expect(document.querySelectorAll("audio:not([hidden])")).toHaveLength(1);
  chooseBackground("Full song");
  expect(document.querySelector(".pitch-note-bass")).toBeNull();
});

it("shows the selected vocal contour independently of its backing and keeps gaps", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const source = job();
  source.pitch = { ...pitch, tracks: [
    { ...pitch.tracks[0], contour_model: "mpm-dominant-voice", contour: [
      { time_s: 1, frequency_hz: 440, confidence: 0.9 },
      { time_s: 1.02, frequency_hz: 445, confidence: 0.9 },
      { time_s: 1.04, frequency_hz: null, confidence: 0 },
      { time_s: 1.06, frequency_hz: 450, confidence: 0.9 },
    ] },
    pitch.tracks[1],
  ] };
  render(() => <PitchView job={source} />);
  const path = document.querySelector(".pitch-vocal-contour")!;
  expect(screen.getByText("Detected dominant-vocal pitch")).toBeInTheDocument();
  expect(path.getAttribute("d")).toMatch(/M.*L.*M/);
  const original = path.getAttribute("d");
  fireEvent.click(screen.getByRole("button", { name: "Raise reference pitch one semitone" }));
  expect(path.getAttribute("d")).not.toBe(original);
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "backing" } });
  expect(document.querySelector(".pitch-vocal-contour")).toBeNull();
  expect(screen.getByText(/contour is unavailable/)).toBeInTheDocument();
});

it("does not offer absent accompaniment bytes just because processing flags or a cleaned instrumental exist", () => {
  const source = job();
  source.options.extract_instruments = true;
  source.options.drums = true;
  source.manifest!.push({ label: "instruments-decrowded", filename: "cleaned.mp3", download_name: "cleaned.mp3", duration_s: 70, size_bytes: 100 });
  render(() => <PitchView job={source} />);
  expect(screen.getByRole("button", { name: /Instruments/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Drums only/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Drums \+ Vocals/ })).toBeDisabled();
});

it("uses detected time/pitch geometry, linked melisma, zoom and real player seeking without inventing syllables", () => {
  render(() => <PitchView job={job()} />);
  const notes = document.querySelectorAll<SVGGElement>(".pitch-note");
  expect(notes).toHaveLength(3);
  expect(notes[0].querySelector("text")).toHaveTextContent("C#4");
  expect(notes[0].querySelector("rect")).toHaveAttribute("x", "100");
  expect(notes[0].querySelector("rect")).toHaveAttribute("width", "100");
  const lowY = Number(notes[0].querySelector("rect")!.getAttribute("y"));
  const highY = Number(notes[1].querySelector("rect")!.getAttribute("y"));
  expect(lowY - highY).toBe(48);
  fireEvent.click(notes[0]);
  const audio = document.querySelector("audio")!;
  expect(audio.currentTime).toBe(1.25);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("+25 cents");
  fireEvent.click(screen.getByRole("button", { name: /^world,/ }));
  expect(document.querySelectorAll(".pitch-note-selected")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Zoom in melody" }));
  expect(notes[0].querySelector("rect")).toHaveAttribute("x", "120");
  expect(notes[0].querySelector("rect")).toHaveAttribute("width", "120");
  fireEvent.input(screen.getByRole("slider", { name: "Melody zoom" }), { target: { value: "640" } });
  expect(notes[0].querySelector("rect")).toHaveAttribute("x", "640");
  expect(screen.getByText("0:11.75", { exact: true })).toHaveStyle({ left: "7574px" });
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("approximate full-vocal word alignment");
});

it("maps original reference playback to output time and shows honest empty-stem transitions", () => {
  const source = job();
  source.manifest = [];
  source.has_pitch_vocals = false;
  render(() => <PitchView job={source} />);
  const audio = document.querySelector("audio")!;
  fireEvent.click(document.querySelector(".pitch-note")!);
  expect(audio.currentTime).toBe(1.25);
  audio.currentTime = 5;
  fireEvent.timeUpdate(audio);
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "400");
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "backing" } });
  expect(document.querySelectorAll(".pitch-note")).toHaveLength(0);
  expect(document.querySelector(".pitch-view > [role=status]")).toHaveTextContent("No confident voiced notes detected");
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("Select a note");
});

it("rounds the entire timestamp at the minute rollover rather than displaying impossible 0:60.00", () => {
  render(() => <PitchView job={job()} />);
  const boundary = screen.getByRole("button", { name: /E4, \+25 cents; 1:00.00–1:01.00/ });
  fireEvent.click(boundary);
  expect(document.querySelector(".pitch-selection")).toHaveTextContent("1:00.00–1:01.00");
  expect(document.querySelector(".pitch-selection")).not.toHaveTextContent("0:60.00");
});

it("keeps corrected text separate from original ASR provenance and its downloadable canonical JSON", () => {
  const source = job();
  source.transcript = {
    status: "recognized", language: "en", timestamp_reference: "original", sections: [], structure_model: null, presentation_lines: [],
    segments: [{ start_s: 1, end_s: 2, text: "Good morning" }],
    timestamped_text: "[00:01] Good morning\n", original_timestamped_text: "[00:01] Good morninx\n",
    reference: { status: "corrected", reason: "Tentative spelling correction.", provider: "LRCLIB",
      source_url: "https://lrclib.net/api/get/123", record_id: 123, artist: "Artist", title: "Track", album: null,
      duration_s: 4, agreement: 0.98,
      corrections: [{ word_index: 1, original: "morninx", replacement: "morning", start_s: 1.5, end_s: 2 }],
      original_segments: [{ start_s: 1, end_s: 2, text: "Good morninx" }],
      original_words: [{ start_s: 1.5, end_s: 2, text: "morninx", probability: 0.3 }] },
  };
  render(() => <TranscriptView job={source} />);
  expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("[00:01] Good morning");
  expect(screen.getByText("[00:01] Good morninx")).not.toBeVisible();
  fireEvent.click(screen.getByText("Online alignment and raw recognition details"));
  fireEvent.click(screen.getByText("Original ASR (before reference comparison)"));
  expect(screen.getByText("[00:01] Good morninx")).toBeVisible();
  expect(screen.getByRole("link", { name: "LRCLIB source: Artist — Track" })).toHaveAttribute("href", "https://lrclib.net/api/get/123");
  expect(screen.getByRole("link", { name: "Download lyrics JSON + original ASR" })).toHaveAttribute("href", "/api/jobs/7/lyrics/download.json");
  expect(screen.getByText(/“morninx” → “morning”/)).toHaveTextContent("1.50s on original audio");
});

it("keeps lyrics visible while online alignment and raw recognition are keyboard-expandable details", async () => {
  const source = job();
  source.transcript = {
    status: "recognized", language: "English", timestamp_reference: "original", sections: [], structure_model: null, presentation_lines: [],
    asr_model: "Qwen/Qwen3-ASR-1.7B", word_alignment: "torchaudio/MMS_FA",
    segments: [{ start_s: 31, end_s: 34, text: "Amber lanterns softly shine" }],
    words: [{ start_s: 31, end_s: 32, text: "Amber", probability: null, alignment_score: 0.7 }],
    timestamped_text: "[00:31] Amber lanterns softly shine\n[??:??] Silver branches sway\n",
    original_timestamped_text: "[00:31] Amber lanterns shine\n",
    recognition_chunks: [{ input_start_s: 20, input_end_s: 47, ownership_start_s: 21, ownership_end_s: 46,
      text: "Amber lanterns shine! <img src=x onerror=alert(1)>", language: "English" }],
    reference: {
      status: "partial", reason: "One line reference-aligned; another conflicts.", provider: "LRCLIB",
      source_url: "https://lrclib.net/api/get/123", record_id: 123, artist: "Artist", title: "Track", album: null,
      duration_s: 90, agreement: 0.7, fetched_at: "2026-10-31T12:00:00+00:00", cached: true,
      corrections: [], original_segments: [{ start_s: 31, end_s: 34, text: "Amber lanterns shine" }], original_words: [],
      lines: [
        { text: "Amber lanterns softly shine", status: "aligned", support: 0.75, start_s: 31, end_s: 34,
          unconfirmed_words: ["softly"], recognized_variant: null, reason: "Reference-aligned, not verified." },
        { text: "Silver branches sway", status: "unconfirmed", support: 0.67, start_s: null, end_s: null,
          unconfirmed_words: ["sway"], recognized_variant: "silver branches sleep", reason: "Conflicting variant retained." },
      ],
    },
  };
  render(() => <TranscriptView job={source} />);
  expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("Amber lanterns softly shine");
  expect(screen.getByText(/Cached successful provider record/)).not.toBeVisible();
  expect(screen.getByText("Online alignment and raw recognition details").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByText("Amber lanterns shine! <img src=x onerror=alert(1)>")).not.toBeVisible();

  const details = screen.getByText("Online alignment and raw recognition details");
  expect(details.tagName).toBe("SUMMARY");
  expect(details).toBeVisible();
  fireEvent.click(details);
  expect(screen.getByText(/Cached successful provider record/)).toBeVisible();
  await userEvent.click(screen.getByText("Canonical reference order and audio support"));
  const lines = document.querySelectorAll("ol > li");
  expect(lines[0]).toHaveTextContent("Amber lanterns softly shine");
  expect(lines[1]).toHaveTextContent("Silver branches sway");
  expect(lines[1]).toHaveTextContent("??:??");
  expect(lines[1]).not.toHaveTextContent("nulls");
  expect(lines[0]).toHaveTextContent("Not independently corroborated; no word timestamps: softly");
  expect(lines[1]).toHaveTextContent("Independent recognition variant (preserved): silver branches sleep");
  await userEvent.click(screen.getByText("Raw independent recognition (input windows, not lyric timestamps)"));
  expect(screen.getByText("Amber lanterns shine! <img src=x onerror=alert(1)>")).toBeVisible();
  expect(document.querySelector("img")).toBeNull();
});

it("keeps word timing interactions when alignment provenance is absent", () => {
  const source = job();
  source.pitch = { ...pitch, word_alignment: null };
  render(() => <PitchView job={source} />);
  fireEvent.click(screen.getByRole("button", { name: /^world,/ }));
  expect(document.querySelector("audio")!.currentTime).toBe(1.25);
  expect(document.querySelectorAll(".pitch-note-selected")).toHaveLength(2);
  expect(source.pitch!.words[0]).toEqual(pitch.words[0]);
});
it("seeks from the ruler in output time across zoom and horizontal scroll, clamping to the analysis duration", () => {
  render(() => <PitchView job={job()} />);
  const ruler = document.querySelector<HTMLElement>(".pitch-ruler")!;
  const viewport = document.querySelector<HTMLElement>(".pitch-viewport")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue({
    x: -600, y: 0, left: -600, top: 0, right: 7000, bottom: 32, width: 7600, height: 32,
    toJSON: () => ({}),
  });
  Object.defineProperty(viewport, "scrollLeft", { configurable: true, writable: true, value: 600 });
  fireEvent.input(screen.getByRole("slider", { name: "Melody zoom" }), { target: { value: "200" } });

  fireEvent.click(screen.getByRole("slider", { name: "Pitch timeline position" }), {
    clientX: -600 + 54 + 13.25 * 200,
  });
  const audio = document.querySelector("audio")!;
  expect(audio.currentTime).toBeCloseTo(16.5625);
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "2650");
  fireEvent.click(ruler, { clientX: 30 });
  expect(audio.currentTime).toBeCloseTo(16.5625);
  fireEvent.click(ruler, { clientX: 100_000 });
  expect(audio.currentTime).toBe(87.5);
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "14000");
  fireEvent.keyDown(ruler, { key: "ArrowLeft" });
  expect(audio.currentTime).toBe(86.25);
  expect(ruler).toHaveAttribute("aria-valuenow", "69");
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "13800");
});

it("selects and clears a keyboard loop without playing, and resets it on revision navigation", () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const [current, setCurrent] = createSignal(job());
  render(() => <PitchView job={current()} />);
  const ruler = screen.getByRole("slider", { name: "Pitch timeline position" });
  fireEvent.keyDown(ruler, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(ruler, { key: "ArrowRight", shiftKey: true });
  expect(screen.getByText(/Loop: 0:00.00–0:02.00/)).toBeInTheDocument();
  expect(document.querySelector(".pitch-loop-overlay")).toBeInTheDocument();
  expect(play).not.toHaveBeenCalled();
  fireEvent.keyDown(ruler, { key: "Escape" });
  expect(document.querySelector(".pitch-loop-overlay")).not.toBeInTheDocument();
  fireEvent.keyDown(ruler, { key: "ArrowRight", shiftKey: true });
  setCurrent({ ...current(), result_revision: "new" });
  expect(document.querySelector(".pitch-loop-overlay")).not.toBeInTheDocument();
});

it("switches between full-song and private vocals while preserving output time independently of the analyzed track", () => {
  const source = job();
  source.manifest = [];
  source.has_pitch_vocals = true;
  render(() => <PitchView job={source} />);
  const audio = document.querySelector<HTMLAudioElement>("audio")!;
  fireEvent.click(document.querySelector(".pitch-note")!);
  expect(audio.currentTime).toBe(1.25);
  const vocals = chooseBackground("Just vocals");
  expect(vocals.currentTime).toBe(1);
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "100");
  vocals.currentTime = 5;
  fireEvent.timeUpdate(vocals);
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "backing" } });
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.change(screen.getByLabelText("Pitch vocal stem"), { target: { value: "vocals" } });
  const song = chooseBackground("Full song");
  expect(song.currentTime).toBe(6.25);
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "500");
  expect(song.paused).toBe(true);
});

it("starts on the available full song and preserves a manually chosen backing across job updates", () => {
  const [source, setSource] = createSignal(job());
  render(() => <PitchView job={source()} />);
  expect(screen.getByRole("button", { name: "Full song" })).toHaveAttribute("aria-pressed", "true");
  const song = document.querySelector<HTMLAudioElement>("audio:not([hidden])")!;
  song.currentTime = 6.25;
  fireEvent.timeUpdate(song);
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "5");
  const vocals = chooseBackground("Just vocals");
  expect(vocals.currentTime).toBe(5);
  setSource({ ...source(), title: "Updated job" });
  expect(screen.getByRole("button", { name: "Just vocals" })).toHaveAttribute("aria-pressed", "true");
  expect(document.querySelector("audio:not([hidden])")).toBe(vocals);
});

it("uses a real available backing when the full song is unavailable", () => {
  const source = { ...job(), has_original: false, has_pitch_vocals: false,
    manifest: [{ label: "drums-vocals", filename: "mix.mp3", download_name: "mix.mp3", duration_s: 70, size_bytes: 1 }] };
  render(() => <PitchView job={source} />);
  expect(screen.getByRole("button", { name: "Full song" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Drums \+ Vocals/ })).toHaveAttribute("aria-pressed", "true");
});
it("resets recovered reference and cursor when a different pitch job is mounted into the same view", async () => {
  const first = job();
  first.manifest = [];
  first.has_pitch_vocals = true;
  const second = { ...job(), id: 8, manifest: [], has_pitch_vocals: false };
  const [active, setActive] = createSignal<JobDTO>(first);
  render(() => <PitchView job={active()} />);
  const audio = chooseBackground("Just vocals");
  audio.currentTime = 4;
  fireEvent.timeUpdate(audio);
  expect(document.querySelector(".pitch-playhead")).toHaveAttribute("x1", "400");

  setActive(second);
  await waitFor(() => expect(screen.getByRole("button", { name: "Full song" })).toHaveAttribute("aria-pressed", "true"));
  const nextAudio = document.querySelector<HTMLAudioElement>("audio")!;
  expect(screen.getByRole("button", { name: "Just vocals" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Recover cached vocals" })).toBeInTheDocument();
  expect(nextAudio.currentTime).toBe(0);
});

it("offers cached-vocal recovery without enabling missing vocals", () => {
  const source = job();
  source.manifest = [];
  source.has_pitch_vocals = false;
  render(() => <PitchView job={source} />);
  expect(screen.getByRole("button", { name: "Just vocals" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Recover cached vocals" })).toBeInTheDocument();
});
it("shows immediate pitch-and-lyrics note tooltips and lyrics-only word tooltips on hover and focus", () => {
  render(() => <PitchView job={job()} />);
  const note = document.querySelectorAll<SVGGElement>(".pitch-note")[0];
  expect(note.closest("[title]")).toBeNull();
  expect(note.querySelector("[title], title")).toBeNull();
  fireEvent.pointerEnter(note);
  let tooltip = screen.getByRole("tooltip");
  expect(tooltip.querySelector(".pitch-tooltip-note")).toHaveTextContent("C#4");
  expect(tooltip.querySelector(".pitch-tooltip-lyrics")).toHaveTextContent("world");
  expect(tooltip).not.toHaveTextContent(/confidence|approximate|0:01|model/i);
  fireEvent.pointerLeave(note);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  fireEvent.focus(note);
  tooltip = screen.getByRole("tooltip");
  expect(tooltip.querySelector(".pitch-tooltip-note")).toHaveTextContent("C#4");
  expect(tooltip.querySelector(".pitch-tooltip-lyrics")).toHaveTextContent("world");
  fireEvent.blur(note);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  const word = screen.getByRole("button", { name: /^world,/ });
  expect(word.closest("[title]")).toBeNull();
  expect(word.querySelector("[title], title")).toBeNull();
  fireEvent.pointerEnter(word);
  tooltip = screen.getByRole("tooltip");
  expect(tooltip).toHaveTextContent("world");
  expect(tooltip).not.toHaveTextContent(/C#4|confidence|approximate|0:01|model/i);
  fireEvent.pointerLeave(word);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  fireEvent.focus(word);
  expect(screen.getByRole("tooltip")).toHaveTextContent("world");
  fireEvent.blur(word);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it.each(["note", "word"])("keeps a hovered %s tooltip only while scrolling leaves the pointer on its target", kind => {
  render(() => <PitchView job={job()} />);
  const target = kind === "note"
    ? document.querySelector<SVGGElement>(".pitch-note")!
    : screen.getByRole("button", { name: /^world,/ });
  const hit = vi.fn(() => target as Element | null);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  try {
    fireEvent(target, Object.assign(new Event("pointermove", { bubbles: true }), { pointerType: "mouse", clientX: 42, clientY: 52 }));
    expect(screen.getByRole("tooltip")).toBeVisible();
    fireEvent(target, Object.assign(new Event("pointermove", { bubbles: true }), { pointerType: "mouse", clientX: 47, clientY: 57 }));
    fireEvent.scroll(window);
    expect(hit).toHaveBeenCalledWith(47, 57);
    expect(screen.getByRole("tooltip")).toBeVisible();
    hit.mockReturnValue(null);
    fireEvent.scroll(window);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  } finally {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

it.each(["note", "word"])("restores a %s tooltip when scrolling leaves the pointer within its target", kind => {
  render(() => <PitchView job={job()} />);
  const target = kind === "note"
    ? document.querySelector<SVGGElement>(".pitch-note")!
    : screen.getByRole("button", { name: /^world,/ });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
  fireEvent.pointerEnter(target);
  fireEvent.scroll(window);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  fireEvent(target, Object.assign(new Event("pointermove", { bubbles: true }), { pointerType: "touch" }));
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  fireEvent.click(target);
  expect(screen.getByRole("tooltip")).toHaveTextContent("world");
  for (const pointerType of ["mouse", "pen"]) {
    fireEvent.scroll(window);
    fireEvent(target, Object.assign(new Event("pointermove", { bubbles: true }), { pointerType }));
    expect(screen.getByRole("tooltip")).toBeVisible();
  }
  expect(screen.getByRole("tooltip")).toBeVisible();
  expect(screen.getByRole("tooltip")).toHaveTextContent("world");
  if (kind === "note") expect(screen.getByRole("tooltip")).toHaveTextContent("C#4");
  Reflect.deleteProperty(document, "elementFromPoint");
});
it("does not invent lyrics for an unlinked note", () => {
  render(() => <PitchView job={job()} />);
  const note = document.querySelectorAll<SVGGElement>(".pitch-note")[2];
  fireEvent.pointerEnter(note);
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.querySelector(".pitch-tooltip-note")).toHaveTextContent("E4");
  expect(tooltip.querySelector(".pitch-tooltip-lyrics")).not.toBeInTheDocument();
  expect(tooltip).not.toHaveTextContent(/world|approximate|confidence/i);
});

it.each([300, 900])("follows after three quarters of the visible note region at viewport width %i", width => {
  const player = scrollPlayer();
  Object.defineProperty(player.viewport, "clientWidth", { configurable: true, value: width });
  player.time(10);
  const left = player.viewport.scrollLeft;
  expect(left).toBeGreaterThan(0);
  const crossing = (left + (width - 54) * 0.75) / 100;
  player.time(crossing - 0.001);
  expect(player.viewport.scrollLeft).toBe(left);
  player.time(crossing + 0.001);
  expect(player.viewport.scrollLeft).toBeGreaterThan(left);
  expect(player.audio.currentTime).toBe(crossing + 0.001);
});

it("keeps the three-quarter trigger suspended until a settled manual return", () => {
  const player = scrollPlayer();
  player.time(10);
  player.wheel(3000);
  player.end();
  player.time(30.5);
  player.time(32);
  expect(player.viewport.scrollLeft).toBe(3000);
  player.wheel(3500);
  player.end();
  player.wheel(3077); // Return the current playhead to the middle of the note region.
  player.end();
  const crossing = (3077 + (300 - 54) * 0.75) / 100;
  player.time(crossing - 0.001);
  expect(player.viewport.scrollLeft).toBe(3077);
  player.time(crossing + 0.001);
  expect(player.viewport.scrollLeft).toBeGreaterThan(3077);
});

it("does not confuse automatic scrolling with browsing, and resumes only after a manual return", () => {
  const player = scrollPlayer();
  player.time(5);
  const automatic = player.viewport.scrollLeft;
  player.scroll(automatic);
  expect(player.browsing()).toBe(false);
  player.time(9);
  expect(player.viewport.scrollLeft).toBeGreaterThan(automatic);
  player.wheel(2000);
  player.end();
  expect(player.browsing()).toBe(true);
  player.time(20.5); // The moving playhead enters the stationary browsed window.
  expect(player.viewport.scrollLeft).toBe(2000);
  player.time(24); // And leaves it again, without a user return.
  expect(player.viewport.scrollLeft).toBe(2000);
  player.wheel(2300);
  expect(player.browsing()).toBe(true);
  player.end();
  expect(player.browsing()).toBe(false);
  player.time(28);
  expect(player.viewport.scrollLeft).toBeGreaterThan(2300);
});
it("keeps follow through pointer use and visible pans, pausing only offscreen and resuming on a visible return", () => {
  const player = scrollPlayer();
  player.time(1);
  const ruler = screen.getByRole("slider", { name: "Pitch timeline position" });
  fireEvent.pointerMove(ruler, { pointerId: 1, pointerType: "mouse", clientX: 154, clientY: 0 });
  fireEvent.pointerDown(ruler, { pointerId: 1, button: 0, clientX: 154, clientY: 0 });
  fireEvent.click(ruler, { clientX: 154, clientY: 0 });
  fireEvent.pointerUp(window, { pointerId: 1 });
  expect(player.browsing()).toBe(false);

  fireEvent.pointerDown(player.viewport, { pointerId: 2, button: 0 });
  player.scroll(20);
  fireEvent.pointerUp(window, { pointerId: 2 });
  player.end();
  expect(player.browsing()).toBe(false);
  const playheadX = 54 + Number(ruler.getAttribute("aria-valuenow")) * 100;
  expect(playheadX).toBeGreaterThanOrEqual(player.viewport.scrollLeft + 54);
  expect(playheadX).toBeLessThan(player.viewport.scrollLeft + player.viewport.clientWidth);

  player.time(2.6);
  fireEvent.scroll(player.viewport); // The browser's scroll event for the automatic move is programmatic.
  expect(player.viewport.scrollLeft).toBeGreaterThan(20);
  expect(player.audio.currentTime).toBe(2.6);

  player.wheel(2000);
  player.end();
  expect(player.browsing()).toBe(true);
  player.time(20.5); // Playback re-enters the browsed window without a manual return.
  expect(player.viewport.scrollLeft).toBe(2000);
  expect(player.browsing()).toBe(true);
  player.wheel(2050); // A real horizontal pan with the playhead visible before and after.
  player.end();
  expect(player.browsing()).toBe(false);
  player.time(23.1);
  expect(player.viewport.scrollLeft).toBeGreaterThan(2050);
});

it("keeps horizontal auto-follow active during vertical-only scrolling", () => {
  const player = scrollPlayer();
  player.time(5);
  const left = player.viewport.scrollLeft;
  const top = player.viewport.scrollTop;
  player.wheel(left, top + 40);
  player.end();
  expect(player.viewport.scrollTop).toBe(top + 40);
  expect(player.browsing()).toBe(false);
  player.time(6.9);
  expect(player.viewport.scrollTop).toBe(top + 40);
  expect(player.viewport.scrollLeft).toBeGreaterThan(left);
  expect(player.audio.currentTime).toBe(6.9);
});

it.each([true, false])("resumes following at the native original clock without seeking (paused=%s)", paused => {
  const player = scrollPlayer({ ...job(), has_pitch_vocals: false, manifest: [] });
  player.state.paused = paused;
  player.audio.currentTime = 12.5;
  player.viewport.scrollTop = 120;
  player.wheel(3000, 120);
  expect(player.browsing()).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Resume timeline auto-follow" }));
  expect(player.audio.currentTime).toBe(12.5);
  expect(player.audio.paused).toBe(paused);
  expect(player.viewport.scrollLeft).toBe(54 + 10 * 100 - 300 * 0.25);
  expect(player.viewport.scrollTop).toBe(120);
  expect(player.viewport).toHaveFocus();
  expect(player.browsing()).toBe(false);
  player.end();
  player.wheel(3000, 120);
  expect(player.browsing()).toBe(true);
});

it("offers resume when follow is switched off", () => {
  const player = scrollPlayer();
  fireEvent.click(screen.getByRole("checkbox", { name: "Follow playback" }));
  player.audio.currentTime = 8;
  fireEvent.click(screen.getByRole("button", { name: "Resume timeline auto-follow" }));
  expect(screen.getByRole("checkbox", { name: "Follow playback" })).toBeChecked();
  expect(player.audio.currentTime).toBe(8);
  expect(screen.queryByRole("button", { name: "Resume timeline auto-follow" })).not.toBeInTheDocument();
});

it.each(["no motion", "pinch", "prevented"])("does not strand following after %s wheel input", kind => {
  const player = scrollPlayer();
  player.time(5);
  const initial = player.viewport.scrollLeft;
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 0.01, ctrlKey: kind === "pinch" });
  if (kind === "prevented") wheel.preventDefault();
  fireEvent(player.viewport, wheel);
  if (kind !== "no motion") player.scroll(initial + 10); // Browser layout adjustment, not a claimed pan.
  player.time(9);
  expect(player.viewport.scrollLeft).toBeGreaterThan(initial + 10);
  expect(player.browsing()).toBe(false);
  player.wheel(3000);
  player.time(10);
  expect(player.viewport.scrollLeft).toBe(3000);
});

it("excludes the sticky note axis when recognizing a manual return", () => {
  const player = scrollPlayer();
  player.time(5);
  player.wheel(700);
  player.end();
  player.wheel(520); // x=554 is inside the viewport, but behind its 54px axis.
  player.end();
  expect(player.browsing()).toBe(true);
  player.time(5.1);
  expect(player.viewport.scrollLeft).toBe(520);
  player.wheel(490);
  player.end();
  expect(player.browsing()).toBe(false);
});

it("retains a genuine return while playback advances beyond a high-zoom view before the gesture ends", () => {
  const player = scrollPlayer();
  fireEvent.input(screen.getByRole("slider", { name: "Melody zoom" }), { target: { value: "640" } });
  player.time(5);
  fireEvent.pointerDown(player.viewport, { pointerId: 1 });
  player.scroll(4000);
  player.scroll(3200);
  player.time(6);
  player.end();
  expect(player.browsing()).toBe(true);
  expect(player.viewport.scrollLeft).toBe(3200);
  fireEvent.pointerUp(window, { pointerId: 1 });
  expect(player.browsing()).toBe(false);
  player.time(6.1);
  expect(player.viewport.scrollLeft).toBeGreaterThan(3200);
});

it("revokes a pending return if the user pans away again before releasing the pointer", () => {
  const player = scrollPlayer();
  player.time(5);
  fireEvent.pointerDown(player.viewport, { pointerId: 1 });
  player.scroll(2000);
  player.scroll(470);
  player.scroll(2100);
  player.end();
  fireEvent.pointerUp(window, { pointerId: 1 });
  player.time(6);
  expect(player.browsing()).toBe(true);
  expect(player.viewport.scrollLeft).toBe(2100);
});

it("suspends on horizontal browsing and preserves suspension through pause, seek, source, zoom and preference changes", () => {
  const player = scrollPlayer();
  player.state.paused = true;
  player.time(5);
  player.wheel(3000, player.viewport.scrollTop + 40);
  player.end();
  expect(player.browsing()).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
  const song = chooseBackground("Full song");
  Object.defineProperty(song, "paused", { configurable: true, get: () => player.state.paused });
  fireEvent.input(screen.getByRole("slider", { name: "Melody zoom" }), { target: { value: "200" } });
  player.scroll(player.viewport.scrollLeft);
  const stopped = player.viewport.scrollLeft;
  const preference = screen.getByRole("checkbox", { name: "Follow playback" });
  fireEvent.click(preference);
  fireEvent.click(preference);
  player.state.paused = false;
  song.currentTime = 30;
  fireEvent.timeUpdate(song);
  expect(player.browsing()).toBe(true);
  expect(player.viewport.scrollLeft).toBe(stopped);
  fireEvent.click(preference); // An explicit opt-out survives a manual return.
  player.wheel(10_000);
  player.end();
  player.wheel(4600);
  player.end();
  song.currentTime = 40;
  fireEvent.timeUpdate(song);
  expect(preference).not.toBeChecked();
  expect(player.viewport.scrollLeft).toBe(4600);
});

it("waits for touch and keyboard gestures to finish before honoring their return", () => {
  const player = scrollPlayer();
  player.time(5);
  player.wheel(2000);
  player.end();
  fireEvent.pointerDown(player.viewport, { pointerId: 1, pointerType: "touch" });
  fireEvent.touchStart(player.viewport, { touches: [{ identifier: 1 }] });
  player.scroll(470);
  fireEvent.pointerCancel(window, { pointerId: 1, pointerType: "touch" });
  player.end();
  expect(player.browsing()).toBe(true);
  fireEvent.touchEnd(window, { touches: [] });
  expect(player.browsing()).toBe(false);
  player.wheel(2000);
  player.end();
  fireEvent.keyDown(player.viewport, { key: "ArrowLeft" });
  player.scroll(470);
  player.end();
  expect(player.browsing()).toBe(true);
  fireEvent.keyUp(window, { key: "ArrowLeft" });
  expect(player.browsing()).toBe(false);
});

it("settles legacy scrolling across paint frames and immediately suspends again on late momentum", () => {
  const frame = animationFrames();
  const player = scrollPlayer();
  const removed: [object, PropertyDescriptor][] = [];
  for (let owner: object | null = player.viewport; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, "onscrollend");
    if (descriptor) {
      removed.push([owner, descriptor]);
      Reflect.deleteProperty(owner, "onscrollend");
    }
  }
  try {
    player.time(5);
    player.wheel(2000);
    player.wheel(470);
    frame();
    player.scroll(480);
    frame();
    player.scroll(480, player.viewport.scrollTop + 10);
    frame();
    expect(player.browsing()).toBe(true);
    player.time(20);
    frame();
    expect(player.browsing()).toBe(false);
    player.scroll(460); // Late native inertia, without another wheel event.
    player.time(21);
    expect(player.browsing()).toBe(true);
    expect(player.viewport.scrollLeft).toBe(460);
  } finally {
    for (const [owner, descriptor] of removed) Object.defineProperty(owner, "onscrollend", descriptor);
  }
});

it("advances karaoke and output position between timeupdate events using the actual original-media clock", () => {
  const frame = animationFrames();
  const source = job();
  source.manifest = [];
  source.has_pitch_vocals = false;
  const player = scrollPlayer(source);
  fireEvent.play(player.audio);
  player.audio.currentTime = 1.875;
  frame();
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "1.5");
  expect(screen.getByRole("region", { name: "Current karaoke line" }).querySelector('[aria-current="true"]')).toHaveTextContent("world");
  player.audio.currentTime = 2.5;
  frame();
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "2");
  player.unmount();
  frame();
});

it.each(["pause", "ended", "emptied", "error"])("stops the frame clock on the native %s event", event => {
  const frame = animationFrames();
  const player = scrollPlayer();
  fireEvent.play(player.audio);
  player.audio.currentTime = 1.5;
  frame();
  fireEvent(player.audio, new Event(event));
  player.audio.currentTime = 3;
  frame();
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "1.5");
  if (event === "error") expect(screen.getByRole("alert")).toBeVisible();
});

it("skips five active-media seconds across original and transformed clocks while preserving source and bounds", () => {
  const source = job();
  source.manifest = [];
  const player = scrollPlayer(source);
  player.state.paused = true;
  player.audio.volume = 0.4;
  const back = screen.getByRole("button", { name: "Back 5 seconds" });
  const forward = screen.getByRole("button", { name: "Forward 5 seconds" });
  fireEvent.click(back);
  expect(player.audio.currentTime).toBe(0);
  fireEvent.click(forward);
  expect(player.audio.currentTime).toBe(5);
  expect(screen.getByRole("slider", { name: "Pitch timeline position" })).toHaveAttribute("aria-valuenow", "4");
  expect(player.audio.paused).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Just vocals" }));
  fireEvent.click(forward); // While the source's metadata/seek is pending.
  const vocals = document.querySelector<HTMLAudioElement>("audio[hidden]")!;
  Object.defineProperty(vocals, "readyState", { configurable: true, value: 4 });
  fireEvent.loadedMetadata(vocals);
  fireEvent.seeked(vocals);
  expect(vocals.currentTime).toBe(8);
  expect(vocals.volume).toBe(0.4);
  fireEvent.click(back);
  expect(vocals.currentTime).toBe(3);
  vocals.currentTime = 68;
  fireEvent.timeUpdate(vocals);
  fireEvent.click(forward);
  expect(vocals.currentTime).toBe(pitch.duration_s);
  const song = chooseBackground("Full song");
  fireEvent.click(forward);
  expect(song.currentTime).toBe(pitch.source_duration_s);
});

it("shows reviewed lyric authority separately from the unchanged provider and raw recognition", () => {
  const source = job();
  source.transcript = {
    status: "recognized", language: "en", timestamp_reference: "original",
    sections: [], structure_model: null, presentation_lines: [],
    segments: [{ start_s: 1, end_s: 2, text: "Silver light" }],
    timestamped_text: "[00:01] Silver light\n",
    original_timestamped_text: "[00:01] Silver night\n",
    reference: {
      status: "partial", reason: "Reviewed text; independent timing checks retained.",
      provider: "LRCLIB", source_url: "https://lrclib.net/api/get/123",
      reviewed_source_url: "https://example.org/author-correction",
      reviewed_sha256: "a".repeat(64), record_id: 123,
      artist: "Artist", title: "Track", album: null, duration_s: 4, agreement: 0.8,
      corrections: [], original_segments: [{ start_s: 1, end_s: 2, text: "Silver night" }],
      original_words: [],
    },
  };
  render(() => <TranscriptView job={source} />);
  expect(screen.getByLabelText("Timestamped lyrics")).toHaveTextContent("[00:01] Silver light");
  fireEvent.click(screen.getByText("Online alignment and raw recognition details"));
  expect(screen.getByRole("link", { name: "verification source" })).toHaveAttribute(
    "href", "https://example.org/author-correction",
  );
  expect(screen.getByRole("link", { name: "LRCLIB source: Artist — Track" })).toHaveAttribute(
    "href", "https://lrclib.net/api/get/123",
  );
  fireEvent.click(screen.getByText("Original ASR (before reference comparison)"));
  expect(screen.getByText("[00:01] Silver night")).toBeVisible();
});
