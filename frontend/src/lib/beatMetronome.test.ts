import { expect, it, vi } from "vitest";
import { BeatMetronome } from "./beatMetronome";

function audioFixture() {
  const voices: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; frequency: ReturnType<typeof vi.fn>; level: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
  let clock = 10;
  const outputLevel = vi.fn();
  const outputDisconnect = vi.fn();
  const context = {
    get currentTime() { return clock; }, state: "running", destination: {}, close: vi.fn().mockResolvedValue(undefined),
    createOscillator() {
      const voice = { start: vi.fn(), stop: vi.fn(), frequency: vi.fn(), level: vi.fn(), disconnect: vi.fn() };
      voices.push(voice);
      return { type: "", frequency: { setValueAtTime: voice.frequency }, connect: vi.fn(), disconnect: voice.disconnect, start: voice.start, stop: voice.stop, onended: null };
    },
    createGain() {
      return voices.length
        ? { gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: voices.at(-1)!.level }, connect: vi.fn(), disconnect: vi.fn() }
        : { gain: { setValueAtTime: outputLevel }, connect: vi.fn(), disconnect: outputDisconnect };
    },
  };
  return { context: context as unknown as AudioContext, voices, outputLevel, outputDisconnect, advance: (amount: number) => { clock += amount; } };
}
const beats = [
  { time_s: 1, is_downbeat: false, confidence: null },
  { time_s: 1.1, is_downbeat: true, confidence: 0.8 },
  { time_s: 1.2, is_downbeat: false, confidence: 0.7 },
];

it("schedules each detected event once at its clock position with the tracked accent", () => {
  const f = audioFixture();
  const player = new BeatMetronome(f.context, beats);
  player.tick(0.95, 1);
  expect(f.voices).toHaveLength(1);
  expect(f.voices[0].start).toHaveBeenCalledWith(10.05);
  expect(f.voices[0].frequency).toHaveBeenCalledWith(800, 10.05);
  expect(f.voices[0].level).toHaveBeenCalledWith(0.1, 10.053);
  f.advance(0.05);
  player.tick(1, 1);
  expect(f.voices).toHaveLength(2);
  expect(f.voices[1].start.mock.calls[0][0]).toBeCloseTo(10.15);
  expect(f.voices[1].frequency.mock.calls[0][0]).toBe(1200);
  expect(f.voices[1].level.mock.calls[0][0]).toBe(0.25);
  player.tick(1, 1);
  expect(f.voices).toHaveLength(2);
});

it("cancels pending clicks on pause, seek, rate changes and dispose without replaying past beats", () => {
  const f = audioFixture();
  const player = new BeatMetronome(f.context, beats);
  player.tick(0.95, 1);
  player.cancel();
  expect(f.voices[0].stop).toHaveBeenLastCalledWith();
  player.tick(1.045, 0.5);
  expect(f.voices[1].start.mock.calls[0][0]).toBeCloseTo(10.11);
  player.tick(1.16, 2);
  expect(f.voices[1].stop).toHaveBeenLastCalledWith();
  expect(f.voices[2].start.mock.calls[0][0]).toBeCloseTo(10.02);
  player.dispose();
  expect(f.voices[2].stop).toHaveBeenLastCalledWith();
  expect(f.context.close).toHaveBeenCalledOnce();
});

it("respects loop boundaries and re-arms on a backwards clock jump", () => {
  const f = audioFixture();
  const player = new BeatMetronome(f.context, beats);
  player.tick(1.05, 1, 1.2);
  expect(f.voices).toHaveLength(1);
  f.advance(0.1);
  player.tick(1.15, 1, 1.2);
  expect(f.voices).toHaveLength(1);
  player.tick(0.95, 1, 1.2);
  expect(f.voices).toHaveLength(2);
  expect(f.voices[1].frequency.mock.calls[0][0]).toBe(800);
});

it("changes live output gain without cancelling, duplicating or retiming scheduled clicks", () => {
  const f = audioFixture();
  const player = new BeatMetronome(f.context, beats);
  player.tick(0.95, 1);
  const start = f.voices[0].start.mock.calls[0][0];
  player.setVolume(0);
  expect(f.outputLevel).toHaveBeenLastCalledWith(0, 10);
  player.setVolume(0.4);
  expect(f.outputLevel).toHaveBeenLastCalledWith(0.4, 10);
  player.setVolume(1.5);
  expect(f.outputLevel).toHaveBeenLastCalledWith(1.5, 10);
  player.tick(0.95, 1);
  expect(f.voices).toHaveLength(1);
  expect(f.voices[0].start).toHaveBeenCalledExactlyOnceWith(start);
  expect(f.voices[0].stop).toHaveBeenCalledExactlyOnceWith(start + 0.05);
  player.dispose();
  expect(f.outputDisconnect).toHaveBeenCalledOnce();
});
