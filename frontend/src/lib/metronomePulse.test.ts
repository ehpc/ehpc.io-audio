import { describe, expect, it } from "vitest";
import type { BeatGridDTO } from "../api";
import { MetronomePulse } from "./metronomePulse";

function grid(times: number[], downbeats: number[]): BeatGridDTO["beats"] {
  return times.map((time_s, index) => ({
    time_s,
    is_downbeat: downbeats.includes(index),
    confidence: null,
  }));
}

describe("MetronomePulse", () => {
  it("uses consecutive downbeats to show changing four- and three-beat measures", () => {
    const pulse = new MetronomePulse(grid([0, 1, 2, 3, 4, 5, 6, 7, 8], [0, 4, 7]));
    expect(pulse.at(2)).toEqual({
      beats: [{ is_downbeat: true }, { is_downbeat: false }, { is_downbeat: false }, { is_downbeat: false }],
      activeIndex: 2,
      meterKnown: true,
    });
    expect(pulse.at(4)).toEqual({
      beats: [{ is_downbeat: true }, { is_downbeat: false }, { is_downbeat: false }],
      activeIndex: 0,
      meterKnown: true,
    });
    expect(pulse.at(7)).toEqual({
      beats: [{ is_downbeat: true }],
      activeIndex: 0,
      meterKnown: false,
    });
  });

  it("shows a single event-accented pulse for incomplete opening and final bars", () => {
    const pulse = new MetronomePulse(grid([1, 2, 3, 4, 5, 6, 7], [2, 5]));
    expect(pulse.at(0)).toEqual({
      beats: [{ is_downbeat: false }], activeIndex: null, meterKnown: false,
    });
    expect(pulse.at(2)).toEqual({
      beats: [{ is_downbeat: false }], activeIndex: 0, meterKnown: false,
    });
    expect(pulse.at(3)).toMatchObject({ beats: [{ is_downbeat: true }, { is_downbeat: false }, { is_downbeat: false }], meterKnown: true });
    expect(pulse.at(6)).toEqual({ beats: [{ is_downbeat: true }], activeIndex: 0, meterKnown: false });
    expect(pulse.at(6.2)).toEqual({ beats: [{ is_downbeat: true }], activeIndex: null, meterKnown: false });
    expect(pulse.at(7)).toEqual({ beats: [{ is_downbeat: false }], activeIndex: 0, meterKnown: false });
    expect(pulse.at(6)).toEqual({ beats: [{ is_downbeat: true }], activeIndex: 0, meterKnown: false });
  });

  it("uses one pulse rather than a fabricated bar for a long grid without downbeats", () => {
    const pulse = new MetronomePulse(grid(Array.from({ length: 500 }, (_, i) => i + 1), []));
    expect(pulse.at(250)).toEqual({
      beats: [{ is_downbeat: false }],
      activeIndex: 0,
      meterKnown: false,
    });
    expect(pulse.at(250.2)).toEqual({
      beats: [{ is_downbeat: false }],
      activeIndex: null,
      meterKnown: false,
    });
    expect(pulse.at(499)?.activeIndex).toBe(0);
    expect(pulse.at(2)?.activeIndex).toBe(0);
  });

  it("flashes only after actual events, capped at the next beat, and expires after the last", () => {
    const pulse = new MetronomePulse(grid([1, 1.1, 2], [0]));
    expect(pulse.at(0.99)?.activeIndex).toBeNull();
    expect(pulse.at(1)?.activeIndex).toBe(0);
    expect(pulse.at(1.099)?.activeIndex).toBe(0);
    expect(pulse.at(1.1)?.activeIndex).toBe(0);
    expect(pulse.at(1.099)).not.toBe(pulse.at(1.1));
    expect(pulse.at(1.24)?.activeIndex).toBe(0);
    expect(pulse.at(1.26)?.activeIndex).toBeNull();
    expect(pulse.at(2)?.activeIndex).toBe(0);
    expect(pulse.at(2.16)?.activeIndex).toBeNull();
    expect(pulse.at(100)?.activeIndex).toBeNull();
  });

  it("is deterministic across seeks and reuses cached states and measure arrays", () => {
    const pulse = new MetronomePulse(grid([1, 2, 3, 4], [0, 3]));
    const first = pulse.at(1);
    const idle = pulse.at(1.5);
    const second = pulse.at(2);
    pulse.at(4);
    expect(pulse.at(1.01)).toBe(first);
    expect(pulse.at(2.5)).toBe(idle);
    expect(pulse.at(2.01)).toBe(second);
    expect(first?.beats).toBe(idle?.beats);
    expect(second?.beats).toBe(first?.beats);
    expect(pulse.at(0)).toBe(idle);
  });

  it("returns null for an empty grid", () => {
    const pulse = new MetronomePulse([]);
    expect(pulse.at(-1)).toBeNull();
    expect(pulse.at(0)).toBeNull();
    expect(pulse.at(100)).toBeNull();
  });
});
