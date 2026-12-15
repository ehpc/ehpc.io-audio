import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { PitchNoteDTO } from "~/api";
import PianoKeyboard from "./PianoKeyboard";

const note: PitchNoteDTO = { start_s: 1, end_s: 2, midi: 61.25, frequency_hz: 281, note: "C#4", cents: 25, confidence: 0.9, word_indices: [] };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("spells black piano keys in the key without changing their physical identity", () => {
  render(() => <PianoKeyboard notes={[note]} rangeNotes={[note]} position={1} playing={true} musicalKey="Bb minor" />);
  const key = screen.getByRole("button", { name: "Piano Db4" });
  expect(key).toHaveClass("piano-key-black");
  expect(key).toHaveAttribute("aria-pressed", "true");
});

it("highlights rounded detected notes only while playing and within the half-open interval", () => {
  const [position, setPosition] = createSignal(1);
  const [playing, setPlaying] = createSignal(false);
  render(() => <PianoKeyboard notes={[note]} rangeNotes={[note]} position={position()} playing={playing()} />);
  const key = screen.getByRole("button", { name: "Piano C#4" });
  expect(key).toHaveAttribute("aria-pressed", "false");
  setPlaying(true);
  expect(key).toHaveAttribute("aria-pressed", "true");
  setPosition(2);
  expect(key).toHaveAttribute("aria-pressed", "false");
  setPosition(1.5);
  setPlaying(false);
  expect(key).toHaveAttribute("aria-pressed", "false");
});

it("keeps nested and equal-onset voice notes active independently", () => {
  const notes = [
    { ...note, midi: 60, start_s: 1, end_s: 5 },
    { ...note, midi: 72, start_s: 2, end_s: 3 },
    { ...note, midi: 67, start_s: 2, end_s: 4 },
  ];
  const [position, setPosition] = createSignal(2);
  render(() => <PianoKeyboard notes={notes} rangeNotes={notes} position={position()} playing={true} />);
  const c4 = screen.getByRole("button", { name: "Piano C4" });
  const c5 = screen.getByRole("button", { name: "Piano C5" });
  const g4 = screen.getByRole("button", { name: "Piano G4" });
  expect(c4).toHaveAttribute("aria-pressed", "true");
  expect(c5).toHaveAttribute("aria-pressed", "true");
  expect(g4).toHaveAttribute("aria-pressed", "true");
  setPosition(3);
  expect(c5).toHaveAttribute("aria-pressed", "false");
  expect(c4).toHaveAttribute("aria-pressed", "true");
  expect(g4).toHaveAttribute("aria-pressed", "true");
  setPosition(4);
  expect(g4).toHaveAttribute("aria-pressed", "false");
  expect(c4).toHaveAttribute("aria-pressed", "true");
});

it("scrolls to fit the whole active chord without losing a sustained note", () => {
  const notes = [
    { ...note, midi: 60, start_s: 1, end_s: 5 },
    { ...note, midi: 67, start_s: 2, end_s: 4 },
  ];
  const range = [{ ...note, midi: 36 }, { ...note, midi: 84 }];
  const [position, setPosition] = createSignal(0);
  const { container } = render(() => <PianoKeyboard notes={notes} rangeNotes={range} position={position()} playing={true} />);
  const viewport = container.querySelector<HTMLDivElement>(".piano-scroll")!;
  Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 240 });
  viewport.scrollLeft = 0;
  setPosition(2);
  const c4 = screen.getByRole("button", { name: "Piano C4" });
  const g4 = screen.getByRole("button", { name: "Piano G4" });
  const left = Number.parseFloat(c4.style.left);
  const right = Number.parseFloat(g4.style.left) + 40;
  expect(viewport.scrollLeft).toBeGreaterThan(0);
  expect(viewport.scrollLeft).toBeLessThanOrEqual(left);
  expect(viewport.scrollLeft + viewport.clientWidth).toBeGreaterThanOrEqual(right);
});

it("renders no piano volume control and does not create audio on mount", () => {
  const constructor = vi.fn();
  vi.stubGlobal("AudioContext", constructor);
  render(() => <PianoKeyboard notes={[note]} rangeNotes={[note]} position={0} playing={false} />);
  expect(screen.getByRole("region", { name: "Piano keyboard" }).querySelector('input[type="range"]')).toBeNull();
  expect(constructor).not.toHaveBeenCalled();
});


it("cancels a pending audio resume on release, and suppresses held space repeat", async () => {
  vi.useFakeTimers();
  let resume!: () => void;
  const context = { state: "suspended", resume: () => new Promise<void>(resolve => { resume = resolve; }), createGain: vi.fn(), close: () => Promise.resolve(), suspend: vi.fn(() => Promise.resolve()) };
  vi.stubGlobal("AudioContext", vi.fn(function() { return context; }));
  render(() => <PianoKeyboard notes={[]} rangeNotes={[]} position={0} playing={false} />);
  const key = screen.getByRole("button", { name: "Piano C4" });
  const bubbling = vi.fn();
  document.addEventListener("keydown", bubbling);
  fireEvent.keyDown(key, { key: " " });
  fireEvent.keyDown(key, { key: " ", repeat: true });
  expect(key).toHaveAttribute("aria-pressed", "true");
  fireEvent.keyUp(key, { key: " " });
  vi.advanceTimersByTime(250);
  context.state = "running";
  resume();
  await Promise.resolve();
  vi.advanceTimersByTime(250);
  expect(context.suspend).toHaveBeenCalledOnce();
  expect(context.createGain).not.toHaveBeenCalled();
  expect(key).toHaveAttribute("aria-pressed", "false");
  expect(bubbling).not.toHaveBeenCalled();
  document.removeEventListener("keydown", bubbling);
});

it("keeps the held key and song layout stable if analysis changes until release", () => {
  const context = { state: "suspended", resume: () => new Promise<void>(() => {}), close: () => Promise.resolve() };
  vi.stubGlobal("AudioContext", vi.fn(function() { return context; }));
  const [range, setRange] = createSignal([note]);
  const { container } = render(() => <PianoKeyboard notes={[note]} rangeNotes={range()} position={0} playing={false} />);
  const key = container.querySelector<HTMLButtonElement>(".piano-key-white")!;
  const before = [...container.querySelectorAll<HTMLButtonElement>(".piano-key")].map(button => [button, button.style.left]);
  fireEvent.keyDown(key, { key: " " });
  setRange([{ ...note, midi: 90 }]);
  expect(key).toHaveAttribute("aria-pressed", "true");
  expect([...container.querySelectorAll<HTMLButtonElement>(".piano-key")].map(button => [button, button.style.left])).toEqual(before);
  fireEvent.keyUp(key, { key: " " });
  expect(screen.getByRole("button", { name: "Piano F#6" })).toBeInTheDocument();
});
