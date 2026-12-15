import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type Component } from "solid-js";
import type { PitchNoteDTO } from "~/api";
import { createPianoVoice, type PianoVoice } from "~/lib/pianoAudio";
import { noteName } from "~/lib/pitchNotes";
import { pianoLayout, PIANO_BLACK_WIDTH, PIANO_WHITE_WIDTH, type PianoLayout } from "~/lib/pianoLayout";

interface PianoKeyboardProps {
  notes: PitchNoteDTO[];
  rangeNotes: PitchNoteDTO[];
  position: number;
  playing: boolean;
  musicalKey?: string | null;
}


const PianoKeyboard: Component<PianoKeyboardProps> = (props) => {
  const [held, setHeld] = createSignal<Set<number>>(new Set());
  const [error, setError] = createSignal("");
  const tokens = new Map<string, number>();
  let generation = 0;
  const voices = new Map<number, PianoVoice>();
  const liveVoices = new Set<PianoVoice>();
  let context: AudioContext | undefined;
  let disposed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let viewport!: HTMLDivElement;
  const [viewportWidth, setViewportWidth] = createSignal(560);
  let pendingWidth: number | undefined;
  // Preserve the rendered keys and their positions throughout a manual hold,
  // even if the viewport or the song analysis changes before release.
  const layout = createMemo<PianoLayout>(previous => held().size ? previous : pianoLayout(props.rangeNotes, viewportWidth()), pianoLayout(props.rangeNotes, 560));
  createEffect(on([layout, viewportWidth], ([current, width], previous) => {
    if (!viewport || tokens.size || (previous && width === previous[1] && current.left === previous[0].left && current.width === previous[0].width && current.center === previous[0].center)) return;
    viewport.scrollLeft = Math.max(0, current.center - viewport.clientWidth / 2);
  }));
  const active = createMemo(() => new Set(
    props.playing
      ? props.notes.filter(note => note.start_s <= props.position && props.position < note.end_s)
        .map(note => Math.round(note.midi))
      : [],
  ));
  createEffect(() => {
    const midis = active();
    if (!midis.size || held().size || !viewport) return;
    const current = layout();
    const keys = current.keys.filter(key => midis.has(key.midi));
    if (!keys.length) return;
    const left = Math.min(...keys.map(key => key.left - current.left));
    const right = Math.max(...keys.map(key =>
      key.left - current.left + (key.black ? PIANO_BLACK_WIDTH : PIANO_WHITE_WIDTH)));
    if (right - left > viewport.clientWidth) {
      viewport.scrollLeft = Math.max(0, (left + right - viewport.clientWidth) / 2);
    } else if (left < viewport.scrollLeft) viewport.scrollLeft = left;
    else if (right > viewport.scrollLeft + viewport.clientWidth) viewport.scrollLeft = right - viewport.clientWidth;
  });
  const scheduleIdle = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!tokens.size && context?.state === "running") void context.suspend().catch(() => {});
    }, 200);
  };
  const refreshHeld = () => setHeld(new Set(tokens.values()));
  const release = (token: string) => {
    const midi = tokens.get(token);
    if (midi === undefined) return;
    tokens.delete(token);
    if (![...tokens.values()].includes(midi)) {
      voices.get(midi)?.release();
      voices.delete(midi);
    }
    if (!tokens.size) scheduleIdle();
    if (!tokens.size && pendingWidth !== undefined) { setViewportWidth(pendingWidth); pendingWidth = undefined; }
    refreshHeld();
  };
  const releaseAll = () => {
    generation++;
    tokens.clear();
    for (const voice of voices.values()) voice.release();
    voices.clear();
    scheduleIdle();
    if (pendingWidth !== undefined) { setViewportWidth(pendingWidth); pendingWidth = undefined; }
    refreshHeld();
  };
  const press = (token: string, midi: number) => {
    if (tokens.has(token)) return;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
    tokens.set(token, midi);
    refreshHeld();
    const currentGeneration = generation;
    try {
      if (!context || context.state === "closed") {
        if (!window.AudioContext) throw new Error("Web Audio is not supported in this browser.");
        context = new window.AudioContext();
      }
      const instrument = context;
      const ready = instrument.resume();
      void ready.then(() => {
        if (generation !== currentGeneration || tokens.get(token) !== midi || voices.has(midi)) {
          if (!disposed && !tokens.size) scheduleIdle();
          return;
        }
        if (instrument.state !== "running") throw new Error("Audio could not start.");
        let voice: PianoVoice;
        voice = createPianoVoice(instrument, midi, instrument.destination, () => liveVoices.delete(voice));
        liveVoices.add(voice);
        voices.set(midi, voice);
        setError("");
      }).catch(() => { if (generation === currentGeneration && tokens.get(token) === midi) { release(token); setError("Piano audio could not start. Check your browser audio settings."); } });
    } catch (cause) {
      release(token);
      setError(cause instanceof Error ? cause.message : "Piano audio could not start.");
    }
  };
  const visibility = () => { if (document.hidden) releaseAll(); };
  onMount(() => {
    const resize = (width: number) => {
      if (width <= 0) return;
      if (tokens.size) pendingWidth = width;
      else setViewportWidth(width);
    };
    resize(viewport.clientWidth);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(entries => resize(entries[0].contentRect.width));
    observer?.observe(viewport);
    onCleanup(() => observer?.disconnect());
    window.addEventListener("blur", releaseAll);
    document.addEventListener("visibilitychange", visibility);
  });
  onCleanup(() => {
    disposed = true;
    releaseAll();
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    for (const voice of liveVoices) voice.dispose();
    if (context && context.state !== "closed") void context.close().catch(() => {});
    window.removeEventListener("blur", releaseAll);
    document.removeEventListener("visibilitychange", visibility);
  });
  return <section class="piano-keyboard" aria-label="Piano keyboard">
    <p>Play the piano · detected notes light up during playback</p>
    <div class="piano-scroll" ref={viewport}>
      <div class="piano-keys" style={{ width: `${layout().width}px`, "margin-inline": "auto", "--piano-white-width": `${PIANO_WHITE_WIDTH}px`, "--piano-black-width": `${PIANO_BLACK_WIDTH}px` }}>
        <For each={layout().keys}>{key => <button type="button"
          classList={{ "piano-key": true, "piano-key-black": key.black, "piano-key-white": !key.black, "piano-key-active": held().has(key.midi) || active().has(key.midi) }}
          style={{ left: `${key.left - layout().left}px` }} aria-label={`Piano ${noteName(key.midi, props.musicalKey)}`}
          aria-pressed={held().has(key.midi) || active().has(key.midi)}
          onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); press(`p${event.pointerId}`, key.midi); }}
          onPointerUp={event => release(`p${event.pointerId}`)}
          onPointerCancel={event => release(`p${event.pointerId}`)}
          onLostPointerCapture={event => release(`p${event.pointerId}`)}
          on:keydown={event => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) press(`k${key.midi}:${event.key}`, key.midi); } }}
          on:keyup={event => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); event.stopPropagation(); release(`k${key.midi}:${event.key}`); } }}
          onBlur={() => { release(`k${key.midi}: `); release(`k${key.midi}:Enter`); }}
        >{!key.black && noteName(key.midi, props.musicalKey)}</button>}</For>
      </div>
    </div>
    <Show when={error()}><p class="piano-error" role="alert">{error()}</p></Show>
  </section>;
};

export default PianoKeyboard;
