import { describe, expect, it } from "vitest";
import type { PitchContourPointDTO } from "~/api";
import { vocalContourPath, type VocalContourOptions } from "./vocalContour";

const frequency = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
const sample = (time_s: number, midi: number | null): PitchContourPointDTO => ({
  time_s, frequency_hz: midi === null ? null : frequency(midi), confidence: midi === null ? 0 : 0.9,
});
const options = (samples: PitchContourPointDTO[], overrides: Partial<VocalContourOptions> = {}): VocalContourOptions => ({
  samples, zoom: 100, axisWidth: 54, start: 0, end: 1, referenceShift: 0, yForMidi: midi => 100 - midi,
  ...overrides,
});
const points = (path: string) => [...path.matchAll(/([ML])([^ ]+) ([^ ]+)/g)]
  .map(([, command, x, y]) => ({ command, x: Number(x), y: Number(y) }));

describe("recorded vocal contour", () => {
  it("preserves cents curvature and applies fractional reference shift once", () => {
    const frames = [sample(0.1, 69.1), sample(0.12, 69.35), sample(0.14, 68.9)];
    const result = points(vocalContourPath(options(frames, { zoom: 123.5, referenceShift: 0.25 })));
    expect(result.map(p => p.command)).toEqual(["M", "L", "L"]);
    expect(result[0].x).toBeCloseTo(66.35);
    expect(result[1].x).toBeCloseTo(68.82);
    expect(result[0].y).toBeCloseTo(30.65);
    expect(result[1].y).toBeCloseTo(30.4);
    expect(result[2].y).toBeCloseTo(30.85);
  });

  it("breaks on unvoiced frames and missing time, including at a viewport edge", () => {
    const frames = [sample(0, 69), sample(0.02, 69), sample(0.04, null), sample(0.06, 70),
      sample(0.08, 70), sample(0.2, 71), sample(0.22, 71)];
    const result = points(vocalContourPath(options(frames, { start: 0.03, end: 0.21 })));
    expect(result.map(p => p.command)).toEqual(["M", "L", "M", "L"]);
    expect(result.map(p => p.x)).toEqual([60, 62, 74, 75]);
  });

  it("clips segments at both boundaries using the adjacent measured samples", () => {
    const frames = [sample(0, 69), sample(0.02, 70), sample(0.04, 71), sample(0.06, 72)];
    const result = points(vocalContourPath(options(frames, { start: 0.01, end: 0.05 })));
    expect(result.map(p => p.command)).toEqual(["M", "L", "L", "L"]);
    expect(result.map(p => p.x)).toEqual([55, 56, 58, 59]);
    [30.5, 30, 29, 28.5].forEach((y, i) => expect(result[i].y).toBeCloseTo(y));
  });

  it("only accesses a bounded neighborhood of a long source and never mutates it", () => {
    const frames = Array.from({ length: 100_000 }, (_, i) => Object.freeze(sample(i * 0.02, 69 + (i % 3) / 10)));
    Object.freeze(frames);
    let reads = 0;
    const watched = new Proxy(frames, { get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    } });
    const result = points(vocalContourPath(options(watched, { start: 1000.01, end: 1000.11 })));
    expect(result.length).toBeGreaterThan(1);
    expect(reads).toBeLessThan(150);
    expect(frames[50_000]).toEqual(sample(1000, 69 + (50_000 % 3) / 10));
  });

  it("does not draw octave-error spikes, including where they cross viewport boundaries", () => {
    // The middle frame resembles the 190.10s tracker outlier in the reported recording.
    const frames = [sample(0, 62), sample(0.02, 62.2), sample(0.04, 74.1),
      sample(0.06, 62.4), sample(0.08, 62.5)];
    const result = points(vocalContourPath(options(frames, { start: 0.01, end: 0.07, referenceShift: 3.5 })));
    expect(result.map(p => p.command)).toEqual(["M", "L", "M", "M", "L"]);
    expect(result.map(p => p.x)).toEqual([55, 56, 58, 60, 61]);
    expect(result[0].y).toBeCloseTo(34.4);
    expect(result[4].y).toBeCloseTo(34.05);

    // Neither edge may interpolate a segment across a rejected jump.
    expect(points(vocalContourPath(options(frames, { start: 0.025, end: 0.035 })))).toEqual([]);
    expect(points(vocalContourPath(options(frames, { start: 0.045, end: 0.055 })))).toEqual([]);
  });

  it("does not join duplicate or backwards timestamps", () => {
    const frames = [sample(0, 69), sample(0.02, 69.2), sample(0.02, 70),
      sample(0.01, 70.1), sample(0.03, 70.2), sample(0.05, 70.3)];
    const result = points(vocalContourPath(options(frames)));
    expect(result.map(p => p.command)).toEqual(["M", "L", "M", "M", "L", "L"]);
    expect(result.map(p => p.x)).toEqual([54, 56, 56, 55, 57, 59]);
  });

  it("retains continuous glissando and vibrato without snapping or flattening", () => {
    const midis = [60, 62, 64, 66, 68, 68.3, 67.7, 68.2];
    const frames = midis.map((midi, i) => sample(i * 0.02, midi));
    const result = points(vocalContourPath(options(frames, { end: 0.2, referenceShift: -0.5 })));
    expect(result.map(p => p.command)).toEqual(["M", ...Array(7).fill("L")]);
    midis.forEach((midi, i) => expect(result[i].y).toBeCloseTo(100 - midi + 0.5));
  });

  it("uses the transformed local cadence rather than assuming original-clock spacing", () => {
    const frames = [sample(0, 69), sample(0.2, 70), sample(0.4, 71), sample(1, 72), sample(1.2, 73)];
    const result = points(vocalContourPath(options(frames, { end: 1.2 })));
    expect(result.map(p => p.command)).toEqual(["M", "L", "L", "M", "L"]);
  });
});
