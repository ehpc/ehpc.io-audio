import { keyScale } from "./music";

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
let cachedKey: string | null | undefined;
let cachedScale: { name: string; delta: number; natural: number }[] | null = null;

function scaleFor(key: string | null | undefined) {
  if (key !== cachedKey) {
    cachedKey = key;
    cachedScale = keyScale(key ?? null)?.notes.map(name => ({
      name,
      delta: [...name.slice(1)].reduce((sum, char) => sum + (char === "#" ? 1 : -1), 0),
      natural: NATURAL[name[0]],
    })) ?? null;
  }
  return cachedScale;
}

export function noteName(midi: number, musicalKey?: string | null): string {
  const pitch = ((midi % 12) + 12) % 12;
  const scale = scaleFor(musicalKey);
  if (scale) {
    const degree = scale.find(item => ((item.natural + item.delta) % 12 + 12) % 12 === pitch);
    if (degree) return `${degree.name}${(midi - degree.natural - degree.delta) / 12 - 1}`;
    if (scale.reduce((sum, item) => sum + item.delta, 0) < 0) {
      return `${FLAT_NAMES[pitch]}${Math.floor(midi / 12) - 1}`;
    }
  }
  return `${NOTE_NAMES[pitch]}${Math.floor(midi / 12) - 1}`;
}
