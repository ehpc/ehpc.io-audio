import type { PitchContourPointDTO } from "~/api";

export interface VocalContourOptions {
  samples: readonly PitchContourPointDTO[];
  zoom: number;
  axisWidth: number;
  start: number;
  end: number;
  referenceShift: number;
  yForMidi: (midi: number) => number;
}

// Infer the transformed frame cadence locally: tempo changes the output hop.
// A small fixed neighborhood keeps viewport updates independent of song length.
const CADENCE_NEIGHBORS = 8;
// A half-octave jump between adjacent F0 estimates is more likely a tracker
// octave error or voice switch than a continuous vocal trajectory.
const MAX_FRAME_JUMP_SEMITONES = 6;

/** Project sorted, output-clock F0 frames into canvas coordinates. */
export function vocalContourPath({ samples, zoom, axisWidth, start, end, referenceShift, yForMidi }: VocalContourOptions): string {
  if (samples.length === 0 || end <= start) return "";
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (samples[middle].time_s < start) low = middle + 1;
    else high = middle;
  }
  const first = Math.max(0, low - 1);
  let cadence = Infinity;
  const cadenceStart = Math.max(1, low - CADENCE_NEIGHBORS);
  const cadenceEnd = Math.min(samples.length - 1, low + CADENCE_NEIGHBORS);
  for (let i = cadenceStart; i <= cadenceEnd; i++) {
    const step = samples[i].time_s - samples[i - 1].time_s;
    if (step > 0) cadence = Math.min(cadence, step);
  }
  // With only two frames the cadence is unknowable; avoid joining distant points.
  const maxGap = samples.length > 2 && Number.isFinite(cadence) ? cadence * 1.5 : 0.1;
  const parts: string[] = [];
  let previous: { time: number; midi: number; y: number } | undefined;
  let drawing = false;
  const point = (command: "M" | "L", time: number, y: number) => {
    parts.push(`${command}${axisWidth + time * zoom} ${y}`);
  };
  for (let i = first; i < samples.length; i++) {
    const sample = samples[i];
    const frequency = sample.frequency_hz;
    if (frequency === null || frequency <= 0 || !Number.isFinite(frequency)) {
      previous = undefined;
      drawing = false;
    } else {
      const midi = 69 + 12 * Math.log2(frequency / 440) + referenceShift;
      const current = { time: sample.time_s, midi, y: yForMidi(midi) };
      const connected = previous !== undefined && current.time > previous.time
        && current.time - previous.time <= maxGap
        && Math.abs(current.midi - previous.midi) < MAX_FRAME_JUMP_SEMITONES;
      if (connected && previous) {
        const from = Math.max(start, previous.time);
        const to = Math.min(end, current.time);
        if (from <= to) {
          const interpolate = (time: number) => previous!.y + (current.y - previous!.y) * (time - previous!.time) / (current.time - previous!.time);
          if (!drawing) point("M", from, interpolate(from));
          if (to > from) point("L", to, interpolate(to));
          drawing = true;
        }
      } else {
        drawing = false;
        if (current.time >= start && current.time <= end) {
          point("M", current.time, current.y);
          drawing = true;
        }
      }
      previous = current;
    }
    if (sample.time_s >= end) break;
  }
  return parts.join(" ");
}
