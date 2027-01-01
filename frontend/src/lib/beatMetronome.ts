import type { BeatGridDTO } from "~/api";

const LOOKAHEAD = 0.12;
const MIN_LEAD = 0.005;
const MAX_CLOCK_DRIFT = 0.08;
export const MAX_METRONOME_VOLUME = 2;

/** Schedule detected output-clock events against the active media clock, never a BPM estimate. */
export class BeatMetronome {
  private next = 0;
  private anchor?: { output: number; clock: number; rate: number };
  private voices = new Set<{ oscillator: OscillatorNode; gain: GainNode }>();
  private readonly output: GainNode;

  constructor(private readonly context: AudioContext, private readonly beats: BeatGridDTO["beats"]) {
    this.output = context.createGain();
    this.output.connect(context.destination);
  }

  setVolume(volume: number) {
    this.output.gain.setValueAtTime(Math.max(0, Math.min(MAX_METRONOME_VOLUME, volume)), this.context.currentTime);
  }

  cancel() {
    for (const voice of this.voices) {
      voice.oscillator.onended = null;
      voice.oscillator.stop();
      voice.oscillator.disconnect();
      voice.gain.disconnect();
    }
    this.voices.clear();
    this.anchor = undefined;
  }

  tick(output: number, rate: number, loopEnd?: number) {
    if (!Number.isFinite(output) || !Number.isFinite(rate) || rate <= 0 || this.context.state !== "running") {
      this.cancel();
      return;
    }
    const now = this.context.currentTime;
    if (this.anchor && (this.anchor.rate !== rate || Math.abs(output - (this.anchor.output + (now - this.anchor.clock) * rate)) > MAX_CLOCK_DRIFT)) this.cancel();
    if (!this.anchor) {
      let low = 0, high = this.beats.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (this.beats[middle].time_s <= output + MIN_LEAD * rate) low = middle + 1;
        else high = middle;
      }
      this.next = low;
    }
    this.anchor = { output, clock: now, rate };
    while (this.next < this.beats.length) {
      const beat = this.beats[this.next];
      const delay = (beat.time_s - output) / rate;
      if (delay > LOOKAHEAD || (loopEnd !== undefined && beat.time_s >= loopEnd)) break;
      this.next++;
      if (delay < MIN_LEAD) continue;
      const start = now + delay;
      const oscillator = this.context.createOscillator();
      const gain = this.context.createGain();
      const voice = { oscillator, gain };
      this.voices.add(voice);
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(beat.is_downbeat ? 1200 : 800, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(beat.is_downbeat ? 0.25 : 0.10, start + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.045);
      oscillator.connect(gain);
      gain.connect(this.output);
      oscillator.onended = () => { this.voices.delete(voice); oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(start);
      oscillator.stop(start + 0.05);
    }
  }

  dispose() {
    this.cancel();
    this.output.disconnect();
    void this.context.close();
  }
}
