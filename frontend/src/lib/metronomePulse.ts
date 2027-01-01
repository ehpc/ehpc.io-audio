import type { BeatGridDTO } from "../api";

export interface MetronomePulseState {
  beats: readonly { is_downbeat: boolean }[];
  activeIndex: number | null;
  meterKnown: boolean;
}

interface PulseEvent {
  time: number;
  active: MetronomePulseState;
  idle: MetronomePulseState;
}

/** Displays only detected beats, grouped into bars bounded by detected downbeats. */
export class MetronomePulse {
  private readonly events: PulseEvent[] = [];

  constructor(beats: BeatGridDTO["beats"]) {
    // The opening and closing fragments are not necessarily complete measures.
    // A measure's size is known only when both of its downbeats are present.
    let start = 0;
    while (start < beats.length) {
      let end = start + 1;
      while (end < beats.length && !beats[end].is_downbeat) end++;
      const meterKnown = beats[start].is_downbeat && end < beats.length;
      const dots = meterKnown ? beats.slice(start, end).map(({ is_downbeat }) => ({ is_downbeat })) : null;
      const idle: MetronomePulseState | null = dots && { beats: dots, activeIndex: null, meterKnown };
      for (let i = start; i < end; i++) {
        const eventDots = dots ?? [{ is_downbeat: beats[i].is_downbeat }];
        const eventIdle = idle ?? { beats: eventDots, activeIndex: null, meterKnown };
        this.events.push({
          time: beats[i].time_s,
          idle: eventIdle,
          active: { beats: eventDots, activeIndex: dots ? i - start : 0, meterKnown },
        });
      }
      start = end;
    }
  }

  at(outputTime: number): MetronomePulseState | null {
    const events = this.events;
    if (!events.length || Number.isNaN(outputTime)) return null;

    // Find the last event at or before outputTime, independently of prior calls.
    let low = 0;
    let high = events.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (events[middle].time <= outputTime) low = middle + 1;
      else high = middle;
    }
    if (low === 0) return events[0].idle;
    const event = events[low - 1];
    return outputTime - event.time < 0.15 ? event.active : event.idle;
  }
}
