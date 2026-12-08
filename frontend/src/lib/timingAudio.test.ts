import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TimingAudio, TimingAudioOutput } from "./timingAudio";

interface NativeState {
  paused: boolean;
  seeking: boolean;
  time: number;
  ready: number;
}

const states = new WeakMap<HTMLMediaElement, NativeState>();
let output: TimingAudioOutput;
let session: TimingAudio;
let owner: HTMLAudioElement;
let vocal: HTMLAudioElement;
let errors = vi.fn();

function native(element: HTMLAudioElement) {
  const state: NativeState = { paused: true, seeking: false, time: 0, ready: 4 };
  states.set(element, state);
  Object.defineProperties(element, {
    paused: { configurable: true, get: () => state.paused },
    seeking: { configurable: true, get: () => state.seeking },
    readyState: { configurable: true, get: () => state.ready },
    duration: { configurable: true, value: 60 },
    currentTime: { configurable: true, get: () => state.time, set: (time: number) => {
      state.time = time;
      state.seeking = true;
      queueMicrotask(() => element.dispatchEvent(new Event("seeking")));
    } },
  });
  return state;
}

async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function finishSeek(element: HTMLAudioElement) {
  states.get(element)!.seeking = false;
  element.dispatchEvent(new Event("seeked"));
}

beforeEach(async () => {
  errors = vi.fn();
  vi.stubGlobal("AudioContext", class {
    destination = {};
    resume = vi.fn(async () => {});
    close = vi.fn(async () => {});
    createGain() {
      return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    }
    createMediaElementSource() {
      return { connect: (target: unknown) => target, disconnect: vi.fn() };
    }
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    const state = states.get(this)!;
    state.paused = false;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    queueMicrotask(() => {
      if (state.paused) { reject(new DOMException("Interrupted", "AbortError")); return; }
      this.dispatchEvent(new Event("play"));
      this.dispatchEvent(new Event("playing"));
      resolve();
    });
    return promise;
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    const state = states.get(this)!;
    if (state.paused) return;
    state.paused = true;
    queueMicrotask(() => this.dispatchEvent(new Event("pause")));
  });
  owner = document.createElement("audio");
  native(owner);
  output = new TimingAudioOutput(errors);
  session = new TimingAudio([{ start_s: 0, end_s: 60 }], [], errors, output);
  vocal = document.querySelector<HTMLAudioElement>("body > audio[hidden]")!;
  native(vocal);
  await session.prepare(owner, "/vocals.ogg");
});

afterEach(() => {
  session.dispose();
  output.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("holds the backing clock until a playing seek has aligned the voice", async () => {
  await session.play();
  owner.currentTime = 20;
  await settle();
  finishSeek(owner);
  await settle();
  expect(owner.paused).toBe(true);
  expect(vocal.paused).toBe(true);
  // A slow vocal decoder must not let the backing advance beyond its seek target.
  const master = states.get(owner)!;
  if (!master.paused) master.time += 0.4;
  finishSeek(vocal);
  await settle();
  expect(owner.paused).toBe(false);
  expect(vocal.paused).toBe(false);
  expect(vocal.currentTime).toBe(owner.currentTime);
  expect(owner.currentTime).toBe(20);
  expect(errors).not.toHaveBeenCalled();
});

it("only resumes the latest of overlapping live seeks", async () => {
  await session.play();
  owner.currentTime = 10;
  await settle();
  finishSeek(owner);
  await settle();
  owner.currentTime = 30;
  await settle();
  finishSeek(owner);
  await settle();
  const starts = vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length;
  finishSeek(vocal);
  await settle();
  expect(owner.currentTime).toBe(30);
  expect(vocal.currentTime).toBe(30);
  expect(owner.paused || vocal.paused).toBe(false);
  expect(vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length - starts).toBe(2);
  expect(errors).not.toHaveBeenCalled();
});

it("keeps a paused seek paused even after voice readiness arrives", async () => {
  owner.currentTime = 12;
  await settle();
  finishSeek(owner);
  await settle();
  finishSeek(vocal);
  await settle();
  expect(owner.paused && vocal.paused).toBe(true);
  expect(vocal.currentTime).toBe(12);
  await session.play();
  expect(owner.paused || vocal.paused).toBe(false);
});

it("holds the backing while the vocal stream buffers and resumes both at one position", async () => {
  await session.play();
  states.get(vocal)!.ready = 1;
  vocal.dispatchEvent(new Event("waiting"));
  await settle();
  expect(owner.paused && vocal.paused).toBe(true);
  states.get(vocal)!.ready = 3;
  vocal.dispatchEvent(new Event("canplay"));
  await settle();
  expect(owner.paused || vocal.paused).toBe(false);
  expect(vocal.currentTime).toBe(owner.currentTime);
  expect(errors).not.toHaveBeenCalled();
});

it("does not restart a disposed voice when an outstanding seek completes", async () => {
  await session.play();
  owner.currentTime = 25;
  await settle();
  finishSeek(owner);
  await settle();
  session.dispose();
  finishSeek(vocal);
  await settle();
  expect(vocal.paused).toBe(true);
  expect(vocal.isConnected).toBe(false);
  expect(owner.paused).toBe(true);
  expect(errors).not.toHaveBeenCalled();
});

it("stops both streams on a voice failure instead of resuming a stale operation", async () => {
  await session.play();
  owner.currentTime = 15;
  await settle();
  finishSeek(owner);
  await settle();
  vocal.dispatchEvent(new Event("error"));
  finishSeek(vocal);
  await settle();
  expect(owner.paused && vocal.paused).toBe(true);
  expect(errors).toHaveBeenCalledOnce();
});

it("does not resume a paused pair for a queued playing notification", async () => {
  await session.play();
  owner.pause();
  await settle();
  owner.dispatchEvent(new Event("playing"));
  await settle();
  expect(owner.paused && vocal.paused).toBe(true);
  expect(errors).not.toHaveBeenCalled();
});
