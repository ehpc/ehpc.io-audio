import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { Portal } from "solid-js/web";
import type { JobDTO, LearningHint, PitchNoteDTO, SongOutputRef } from "~/api";
import { originalUrl, pitchVocalsUrl, playbackUrl, recoverPitchVocals, resultUrl } from "~/api";
import { displayOutputLabel } from "~/lib/expectedStems";
import { NOTE_NAMES, noteName } from "~/lib/pitchNotes";
import { LivePitchTrace } from "~/lib/livePitchTrace";
import type { MicrophonePitch } from "~/lib/microphonePitch";
import { sameMediaSession } from "~/lib/mediaSession";
import { BeatMetronome, MAX_METRONOME_VOLUME } from "~/lib/beatMetronome";
import { MetronomePulse } from "~/lib/metronomePulse";
import { DEFAULT_TIMING_VOLUME, TimingAudio, TimingAudioOutput } from "~/lib/timingAudio";
import { lexicalMatches, lyricPitchAssociation, lyricPitchAssociations } from "~/lib/karaoke";
import { transposeKey } from "~/lib/music";
import { LyricDisplayProvider, useLyricDisplay } from "~/lib/lyricDisplay";
import { FULL_TIMING_LEVEL, TIMING_HINT_LABELS, timingSelection, timingPracticeLines, type TimingHintLevel } from "~/lib/timingPractice";
import { Button } from "~/components/button";
import { Tooltip, TooltipButton, TooltipTrigger } from "~/components/tooltip";
import TimelineKaraoke, { LYRIC_FONT } from "./TimelineKaraoke";
import PianoKeyboard from "./PianoKeyboard";
import KaraokeFullscreen from "./KaraokeFullscreen";
import MicrophoneTuner from "./MicrophoneTuner";
import VocalPitchContour from "./VocalPitchContour";

interface PitchViewProps {
  job: JobDTO;
  outputs: SongOutputRef[];
  originalWorkId: number | null;
  originalReference?: boolean;
  lyricSeek?: { token: number; seconds: number };
}

const ROW_HEIGHT = 24;
const AXIS_WIDTH = 54;
const MIN_ZOOM = 40;
const MAX_ZOOM = 640;
const ZOOM_STEP = 20;
const MAX_REFERENCE_SHIFT = 24;
const OCTAVE = 12;
const AXIS_PADDING = 2;
const VERTICAL_LOOKAHEAD_SECONDS = 0.5;
const VERTICAL_VISIBLE_FRACTION = 0.9;
const OCTAVE_OFFSETS = [-OCTAVE, OCTAVE];
const HINT_LEVELS: LearningHint[] = ["full", "partial", "first", "hidden"];

function shiftReferenceNote(note: PitchNoteDTO, semitones: number, key?: string | null): PitchNoteDTO {
  const midi = note.midi + semitones;
  return { ...note, midi, note: noteName(Math.round(midi), key), frequency_hz: note.frequency_hz * 2 ** (semitones / 12) };
}
function timeLabel(seconds: number): string {
  const centiseconds = Math.round(seconds * 100);
  const minutes = Math.floor(centiseconds / 6000);
  return `${minutes}:${((centiseconds % 6000) / 100).toFixed(2).padStart(5, "0")}`;
}

interface TimelineLine {
  text: string;
  start_s: number;
  end_s: number;
}

// Pitch words use the output clock; transcript projections use the source clock.
// Only omit a line when the existing word chips already spell the entire line.
function timelineLines(job: JobDTO): TimelineLine[] {
  const rate = (job.pitch?.tempo_percent ?? job.options.tempo_percent) / 100;
  if (!job.transcript || !job.pitch || !Number.isFinite(rate) || rate <= 0) return [];
  const tokens = (text: string) => lexicalMatches(text.normalize("NFC").toLocaleLowerCase()).map(match => match[0]);
  const associations = lyricPitchAssociations(job.lyric_pitch_lines);
  return job.transcript.presentation_lines.flatMap(line => {
    const association = lyricPitchAssociation(associations, line);
    const matching = association
      && association.start_s !== null && association.end_s !== null
      && Number.isFinite(association.start_s) && Number.isFinite(association.end_s)
      && association.start_s >= 0 && association.end_s > association.start_s;
    const start_s = matching ? association.start_s : line.onset_s === null ? null : line.onset_s / rate;
    const end_s = matching ? association.end_s : line.end_s === null ? null : line.end_s / rate;
    if (start_s === null || end_s === null || !Number.isFinite(start_s) || !Number.isFinite(end_s)
      || start_s < 0 || end_s <= start_s || !line.text.trim()) return [];
    const expected = tokens(line.text);
    const shown = job.pitch!.words.filter(word => word.start_s < end_s && word.end_s > start_s)
      .flatMap(word => tokens(word.text));
    if (expected.length > 0 && shown.some((_, i) => expected.every((word, j) => word === shown[i + j]))) return [];
    return [{ text: line.text, start_s, end_s }];
  });
}


interface TimeTick {
  seconds: number;
  label: string;
}

interface PitchTooltip {
  key: object;
  note?: string;
  lyrics: string;
  x: number;
  y: number;
  below: boolean;
}

interface HoverAnchor {
  target: Element;
  key: object;
  lyrics: string;
  note?: string;
  x: number;
  y: number;
}

const PitchTimeline: Component<PitchViewProps> = (props) => {
  const analysis = () => props.job.pitch!;
  const lyrics = useLyricDisplay(() => props.job);
  const activeKey = () => transposeKey(props.job.output_key ?? transposeKey(props.job.original_key, props.job.options.pitch_semitones), referenceShift());
  const timingLines = createMemo(() => timingPracticeLines(props.job));
  const lyricLines = createMemo(() => timelineLines(props.job));
  const hasWordLane = () => Boolean(analysis().word_alignment || analysis().words.length > 0);
  const [trackLabel, setTrackLabel] = createSignal(analysis().tracks[0]?.label ?? "");
  const [zoom, setZoom] = createSignal(100);
  const [position, setPosition] = createSignal(0);
  const [loop, setLoop] = createSignal<{ start: number; end: number } | null>(null);
  const [loopDraft, setLoopDraft] = createSignal<{ start: number; end: number } | null>(null);
  let keyboardLoopAnchor: number | undefined;
  const [selectedNote, setSelectedNote] = createSignal<PitchNoteDTO | null>(null);
  const [selectedWord, setSelectedWord] = createSignal<number | null>(null);
  const [follow, setFollow] = createSignal(true);
  const [metronomeEnabled, setMetronomeEnabled] = createSignal(false);
  const [metronomeError, setMetronomeError] = createSignal("");
  const [metronomeVolume, setMetronomeVolume] = createSignal(100);
  const metronomeDisplay = createMemo(() => metronomeEnabled()
    ? new MetronomePulse(analysis().beat_grid?.beats ?? []) : null);
  const metronomePulse = createMemo(() => metronomeDisplay()?.at(position()) ?? null);
  let metronome: BeatMetronome | undefined;
  let metronomeGeneration = 0;
  const [showBeats, setShowBeats] = createSignal(true);
  const [browsing, setBrowsing] = createSignal(false);
  const [playbackError, setPlaybackError] = createSignal("");
  const [referenceError, setReferenceError] = createSignal("");
  const [nativePaused, setNativePaused] = createSignal(true);
  const [pendingReference, setPendingReference] = createSignal<string | null>(null);
  const [playbackLoading, setPlaybackLoading] = createSignal(false);
  const [timingStarting, setTimingStarting] = createSignal(false);
  const [seeking, setSeeking] = createSignal(false);
  const [seekRevision, setSeekRevision] = createSignal(0);
  const [verticalBrowsing, setVerticalBrowsing] = createSignal(false);
  const [karaokeFullscreen, setKaraokeFullscreen] = createSignal<"karaoke" | "learning" | "timing" | null>(null);
  const [learningHint, setLearningHint] = createSignal<LearningHint>("full");
  const [learningLoading, setLearningLoading] = createSignal(false);
  const [timingLevel, setTimingLevel] = createSignal<TimingHintLevel>(FULL_TIMING_LEVEL);
  const [timingVolume, setTimingVolume] = createSignal(DEFAULT_TIMING_VOLUME);
  const [timingReady, setTimingReady] = createSignal(false);
  let timingAudio: TimingAudio | undefined;
  let timingOutput: TimingAudioOutput | undefined;
  let timingWantsPlay = false;
  const [karaokeFontSize, setKaraokeFontSize] = createSignal<number>(LYRIC_FONT.default);
  const [karaokePitches, setKaraokePitches] = createSignal(false);
  const [referenceShift, setReferenceShift] = createSignal(0);
  const [octaveGuides, setOctaveGuides] = createSignal(false);
  let fullscreenReturnFocus: HTMLElement | null = null;
  const openKaraokeFullscreen = (trigger: HTMLButtonElement) => {
    fullscreenReturnFocus = trigger;
    setKaraokeFullscreen("karaoke");
  };
  const [recoveredVocals, setRecoveredVocals] = createSignal(false);
  const [recoveringVocals, setRecoveringVocals] = createSignal(false);
  const [recoveryError, setRecoveryError] = createSignal("");
  const [tooltip, setTooltip] = createSignal<PitchTooltip | null>(null);
  const tooltipId = createUniqueId();
  const backgroundHelpId = createUniqueId();
  let hoverAnchor: HoverAnchor | undefined;
  const dismissTooltip = () => { hoverAnchor = undefined; setTooltip(null); };
  let audio!: HTMLAudioElement;
  let viewport!: HTMLDivElement;
  const trace = new LivePitchTrace(analysis().duration_s);
  const [traceRevision, setTraceRevision] = createSignal(0);
  const [visibleLeft, setVisibleLeft] = createSignal(0);
  const [visibleWidth, setVisibleWidth] = createSignal(0);
  const [mediaAdvancing, setMediaAdvancing] = createSignal(false);
  const metronomeRunning = () => mediaAdvancing() && !nativePaused() && !seeking()
    && !pendingReference() && !playbackLoading() && !timingStarting();
  const sampleVoice = (pitch: MicrophonePitch | null, listening: boolean) => {
    if (!listening || !audio || !mediaAdvancing() || audio.paused || audio.ended || audio.seeking || audio.error) {
      trace.break();
      return;
    }
    if (trace.sample(fromAudioTime(audio.currentTime), pitch ? pitch.midi + pitch.cents / 100 : null)) {
      setTraceRevision(value => value + 1);
    }
  };
  let lastScrollLeft = 0;
  let lastScrollTop = 0;
  let programmedScroll: { left: number; top: number } | undefined;
  let userScroll = false;
  let legacyScroll = false;
  let userScrolled = false;
  let returnedToPlayhead = false;
  let scrollSettled = false;
  let activePointer: number | null = null;
  let touching = false;
  const heldScrollKeys = new Set<string>();
  let settlingFrame: number | undefined;
  let playbackFrame: number | undefined;
  let verticalFrame: number | undefined;
  let verticalTarget: number | undefined;
  const cancelVerticalFollow = () => {
    if (verticalFrame !== undefined) cancelAnimationFrame(verticalFrame);
    verticalFrame = undefined;
    verticalTarget = undefined;
  };
  let playAttempt = 0;
  const gestureActive = () => activePointer !== null || touching || heldScrollKeys.size > 0;
  const hasNativeScrollEnd = () => "onscrollend" in viewport;
  const cancelSettling = () => {
    if (settlingFrame !== undefined) cancelAnimationFrame(settlingFrame);
    settlingFrame = undefined;
  };
  const finishUserScroll = () => {
    if (gestureActive()) return;
    // Remember the user's return, even if playback has since left the view.
    // Only subsequent manual panning away can revoke that return.
    if (returnedToPlayhead) setBrowsing(false);
    userScroll = false;
    userScrolled = false;
    returnedToPlayhead = false;
    scrollSettled = false;
    cancelSettling();
    if (audio && !audio.paused) followVerticalPitch(position());
  };
  const settleLegacyScroll = () => {
    if (!viewport || hasNativeScrollEnd() || gestureActive() || !userScroll) return;
    cancelSettling();
    let left = viewport.scrollLeft;
    let top = viewport.scrollTop;
    let paintedStill = false;
    const sample = () => {
      settlingFrame = undefined;
      if (gestureActive() || !userScroll) return;
      const still = left === viewport.scrollLeft && top === viewport.scrollTop;
      if (still && paintedStill) {
        finishUserScroll();
        return;
      }
      paintedStill = still;
      left = viewport.scrollLeft;
      top = viewport.scrollTop;
      settlingFrame = requestAnimationFrame(sample);
    };
    settlingFrame = requestAnimationFrame(sample);
  };
  const armUserScroll = () => {
    cancelVerticalFollow();
    userScroll = true;
    legacyScroll = !hasNativeScrollEnd();
    scrollSettled = false;
    cancelSettling();
  };
  const releaseGesture = () => {
    if (gestureActive()) return;
    if (!userScrolled || scrollSettled) finishUserScroll();
    else settleLegacyScroll();
  };
  const moveViewport = (left: number, top = viewport.scrollTop) => {
    returnedToPlayhead = false;
    viewport.scrollLeft = Math.max(0, left);
    viewport.scrollTop = Math.max(0, top);
    lastScrollLeft = viewport.scrollLeft;
    setVisibleLeft(viewport.scrollLeft);
    lastScrollTop = viewport.scrollTop;
    programmedScroll = { left: lastScrollLeft, top: lastScrollTop };
  };
  const onTimelineScroll = () => {
    const left = viewport.scrollLeft;
    const top = viewport.scrollTop;
    const previousLeft = lastScrollLeft;
    setVisibleLeft(left);
    const previousTop = lastScrollTop;
    lastScrollLeft = left;
    lastScrollTop = top;
    const programmed = programmedScroll;
    programmedScroll = undefined;
    if (programmed?.left === left && programmed.top === top) return;
    if (left === previousLeft && top === previousTop) return;
    // Legacy browsers can deliver inertia after a briefly stationary frame.
    // Keep recognizing that gesture; our own scroll writes are excluded above.
    if (!userScroll && legacyScroll) userScroll = true;
    if (!userScroll) return;
    userScrolled = true;
    if (top !== previousTop) {
      cancelVerticalFollow();
      setVerticalBrowsing(true);
    }
    scrollSettled = false;
    if (left !== previousLeft) {
      const x = AXIS_WIDTH + position() * zoom();
      const visibleAt = (offset: number) => x >= offset + AXIS_WIDTH && x < offset + viewport.clientWidth;
      const isVisible = visibleAt(left);
      if (isVisible) returnedToPlayhead = true;
      else {
        returnedToPlayhead = false;
        setBrowsing(true);
      }
    }
    settleLegacyScroll();
  };
  const syncNativePlayback = () => setNativePaused(audio.paused || audio.ended || Boolean(audio.error));
  const stopPlaybackClock = () => {
    if (playbackFrame !== undefined) cancelAnimationFrame(playbackFrame);
    playbackFrame = undefined;
    setMediaAdvancing(false);
    metronome?.cancel();
    trace.break();
    if (audio) syncNativePlayback();
  };
  const startPlaybackClock = () => {
    stopPlaybackClock();
    setPlaybackError("");
    const frame = () => {
      playbackFrame = undefined;
      if (audio.paused || audio.ended || audio.error) return;
      const range = loop();
      if (range && audio.currentTime >= Math.min(toAudioTime(range.end), mediaLimit())) seek(range.start);
      updatePosition();
      if (metronomeRunning() && !audio.seeking) {
        metronome?.tick(fromAudioTime(audio.currentTime), audio.playbackRate / (activeSourceClock() ? analysis().tempo_percent / 100 : 1), loop()?.end);
      } else metronome?.cancel();
      timingAudio?.tick();
      playbackFrame = requestAnimationFrame(frame);
    };
    playbackFrame = requestAnimationFrame(frame);
  };
  const showTooltip = (target: Element, key: object, lyrics: string, note?: string) => {
    const rect = target.getBoundingClientRect();
    const visible = viewport.getBoundingClientRect();
    const left = Math.max(rect.left, visible.left + AXIS_WIDTH);
    const right = Math.min(rect.right, visible.right);
    const top = Math.max(rect.top, visible.top + 32);
    const bottom = Math.min(rect.bottom, visible.bottom);
    const below = top < 80;
    const margin = Math.min(160, window.innerWidth / 2);
    setTooltip({
      key, note, lyrics, below,
      x: Math.max(margin, Math.min(window.innerWidth - margin, (left + right) / 2)),
      y: below ? bottom + 8 : top - 8,
    });
  };
  const showNoteTooltip = (target: Element, note: PitchNoteDTO) => {
    showTooltip(target, note, bassNotes().includes(note) ? "Bass" : note.word_indices.map(index => lyrics.text(analysis().words[index]?.text ?? "")).filter(Boolean).join(" "), note.note);
  };
  const updateHoverPosition = (event: PointerEvent, target: Element, key: object) => {
    if ((event.pointerType !== "mouse" && event.pointerType !== "pen") ||
      hoverAnchor?.target !== target || hoverAnchor.key !== key || tooltip()?.key !== key) return false;
    hoverAnchor.x = event.clientX;
    hoverAnchor.y = event.clientY;
    return true;
  };
  const hoverTooltip = (event: PointerEvent, target: Element, key: object, lyrics: string, note?: string) => {
    if (event.pointerType === "mouse" || event.pointerType === "pen") {
      hoverAnchor = { target, key, lyrics, note, x: event.clientX, y: event.clientY };
    }
    else hoverAnchor = undefined;
    showTooltip(target, key, lyrics, note);
  };
  const hoverNote = (event: PointerEvent, target: Element, note: PitchNoteDTO) => {
    if (updateHoverPosition(event, target, note)) return;
    hoverTooltip(event, target, note, bassNotes().includes(note) ? "Bass" : note.word_indices.map(index => lyrics.text(analysis().words[index]?.text ?? "")).filter(Boolean).join(" "), note.note);
  };
  const hoverWord = (event: PointerEvent, target: Element, word: { text: string }) => {
    if (!updateHoverPosition(event, target, word)) hoverTooltip(event, target, word, lyrics.text(word.text));
  };
  const scrollTooltip = () => {
    const focused = document.activeElement;
    const current = tooltip();
    if (!hoverAnchor && current && focused instanceof Element && focused.getAttribute("aria-describedby") === tooltipId) {
      showTooltip(focused, current.key, current.lyrics, current.note);
      return;
    }
    const anchor = hoverAnchor;
    if (!anchor || tooltip()?.key !== anchor.key || !anchor.target.isConnected) { dismissTooltip(); return; }
    const hit = document.elementFromPoint(anchor.x, anchor.y);
    if (!hit || !anchor.target.contains(hit)) { dismissTooltip(); return; }
    showTooltip(anchor.target, anchor.key, anchor.lyrics, anchor.note);
  };
  onMount(() => {
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => setVisibleWidth(viewport?.clientWidth ?? 0));
    if (viewport) { setVisibleWidth(viewport.clientWidth); resize?.observe(viewport); }
    window.addEventListener("scroll", scrollTooltip, true);
    window.addEventListener("resize", dismissTooltip);
    const pointerEnded = (event: PointerEvent) => {
      if (event.pointerId !== activePointer) return;
      activePointer = null;
      // Touch panning cancels the pointer before the finger and inertia finish.
      if (event.type !== "pointercancel") releaseGesture();
      else settleLegacyScroll();
    };
    const touchEnded = (event: TouchEvent) => {
      if (event.touches.length === 0) {
        touching = false;
        releaseGesture();
      }
    };
    const keyEnded = (event: KeyboardEvent) => {
      heldScrollKeys.delete(event.key);
      releaseGesture();
    };
    const scrollEnded = (event: Event) => {
      if (event.target !== viewport || !userScroll || !userScrolled) return;
      scrollSettled = true;
      finishUserScroll();
    };
    const otherAudioStarted = (event: Event) => {
      if (event.target instanceof HTMLAudioElement && !event.target.paused && event.target !== audio
        && !sameMediaSession(event.target, audio)
        && (!pending || event.target !== slots[pending.slot])) {
        cancelReference(false);
        if (karaokeFullscreen() === "timing") {
          stopTiming();
          setReferenceError("Timing practice stopped because another player started.");
        }
      }
    };
    document.addEventListener("play", otherAudioStarted, true);
    window.addEventListener("pointerup", pointerEnded);
    window.addEventListener("pointercancel", pointerEnded);
    window.addEventListener("touchend", touchEnded, { passive: true });
    window.addEventListener("touchcancel", touchEnded, { passive: true });
    window.addEventListener("keyup", keyEnded);
    window.addEventListener("scrollend", scrollEnded, true);
    onCleanup(() => {
      resize?.disconnect();
      playAttempt++;
      stopTiming();
      cancelReference(false);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      document.removeEventListener("play", otherAudioStarted, true);
      window.removeEventListener("scroll", scrollTooltip, true);
      window.removeEventListener("resize", dismissTooltip);
      window.removeEventListener("pointerup", pointerEnded);
      window.removeEventListener("pointercancel", pointerEnded);
      window.removeEventListener("touchend", touchEnded);
      window.removeEventListener("touchcancel", touchEnded);
      window.removeEventListener("keyup", keyEnded);
      window.removeEventListener("scrollend", scrollEnded, true);
      cancelSettling();
      cancelVerticalFollow();
      stopPlaybackClock();
      metronomeGeneration++;
      metronome?.dispose();
      timingOutput?.dispose();
    });
  });
  const track = createMemo(() => analysis().tracks.find(item => item.label === trackLabel()) ?? analysis().tracks[0]);
  const vocalTrack = createMemo(() => {
    const tracks = analysis().tracks.filter(item => /vocals|^(lead|backing|female|male)$/i.test(item.label));
    return tracks.find(item => item.label === "vocals" && item.notes.length > 0)
      ?? tracks.find(item => item.notes.length > 0) ?? tracks[0];
  });
  const trackIndex = createMemo(() => analysis().tracks.indexOf(track()!));
  const sourceNotes = () => track()?.notes ?? [];
  const allSourceNotes = createMemo(() => analysis().tracks.flatMap(item => item.notes));
  const shiftBounds = createMemo(() => {
    const values = allSourceNotes().map(note => Math.round(note.midi));
    return {
      min: values.length ? Math.max(-MAX_REFERENCE_SHIFT, -Math.min(...values)) : -MAX_REFERENCE_SHIFT,
      max: values.length ? Math.min(MAX_REFERENCE_SHIFT, 127 - Math.max(...values)) : MAX_REFERENCE_SHIFT,
    };
  });
  const notes = createMemo(() => sourceNotes().map(note => shiftReferenceNote(note, referenceShift(), activeKey())));
  const guideNotes = createMemo(() => {
    if (!octaveGuides()) return [];
    const guides: PitchNoteDTO[] = [];
    for (const note of notes()) {
      for (const offset of OCTAVE_OFFSETS) {
        if (note.midi + offset >= 0 && note.midi + offset <= 127) guides.push(shiftReferenceNote(note, offset, activeKey()));
      }
    }
    return guides;
  });
  const pianoRangeNotes = createMemo(() => allSourceNotes().map(note => shiftReferenceNote(note, referenceShift(), activeKey())));
  const pitchHeight = () => rows().length * ROW_HEIGHT;
  const width = () => Math.max(600, analysis().duration_s * zoom());
  const ticks = createMemo<TimeTick[]>(() => {
    const step = zoom() >= 320 ? 0.25 : zoom() >= 160 ? 0.5 : zoom() >= 80 ? 1 : 2;
    return Array.from({ length: Math.floor(analysis().duration_s / step) + 1 }, (_, index) => {
      const seconds = index * step;
      return { seconds, label: step < 1 ? timeLabel(seconds) : timeLabel(seconds).slice(0, -3) };
    });
  });
  const output = (key: string): SongOutputRef | undefined => {
    const direct = props.outputs.find(item => item.identity === key)
      ?? (key === "bass-vocals" ? props.outputs.find(item => item.identity === `mix:${props.job.options.decrowd ? "bass:decrowded" : "bass"},${props.job.options.decrowd_vocals ? "vocals-decrowded" : "vocals"}${props.job.options.dereverb ? "-dry" : ""}`) : undefined)
      ?? (key === "drums-bass-vocals" ? props.outputs.find(item => item.identity === `mix:${props.job.options.decrowd ? "bass:decrowded,drums:decrowded" : "bass,drums"},${props.job.options.decrowd_vocals ? "vocals-decrowded" : "vocals"}${props.job.options.dereverb ? "-dry" : ""}`) : undefined)
      ?? props.outputs.find(item => item.label === key && ["song", "vocals", "instruments", "drums", "drums-vocals", "bass", "bass-vocals", "drums-bass-vocals"].includes(key));
    if (direct || key !== "drums-bass-vocals") return direct;
    const drums = output("drums"), bass = output("bass"), vocals = output("vocals");
    if (!drums || !bass || !vocals || [bass, vocals].some(item => item.work_id !== drums.work_id || item.revision !== drums.revision)) return undefined;
    return { ...drums, identity: key, label: key, display_name: "Drums + Bass + Vocals" };
  };
  const hasOutput = (label: string) => Boolean(output(label));
  const hasVocals = () => hasOutput("vocals") || recoveredVocals() || props.job.has_pitch_vocals;
  const hasSong = () => hasOutput("song") || props.originalWorkId !== null;
  const otherReferences = () => props.outputs.filter(item =>
    !["vocals", "song", "instruments", "drums", "drums-vocals", "bass", "bass-vocals", "drums-bass-vocals"].some(role => output(role) === item));
  const initialTrack = track()?.label;
  const [reference, setReference] = createSignal(
    hasSong() ? "song"
      : initialTrack && hasOutput(initialTrack) && (initialTrack !== "vocals" || hasVocals())
        ? initialTrack : hasVocals() ? "vocals"
          : hasOutput("drums-vocals") ? "drums-vocals" : hasOutput("instruments") ? "instruments"
            : hasOutput("drums") ? "drums" : otherReferences()[0]?.identity ?? "song",
  );
  const bassNotes = createMemo(() => (reference() === "bass" || reference() === "bass-vocals" || reference() === "drums-bass-vocals")
    ? (analysis().tracks.find(item => item.label === "bass")?.notes ?? []).map(note => shiftReferenceNote(note, referenceShift(), activeKey())) : []);
  const rows = createMemo(() => {
    let minimum = Infinity, maximum = -Infinity;
    for (const note of [...sourceNotes(), ...(vocalTrack()?.notes ?? []), ...(reference() === "bass" || reference() === "bass-vocals" || reference() === "drums-bass-vocals" ? analysis().tracks.find(item => item.label === "bass")?.notes ?? [] : [])]) {
      minimum = Math.min(minimum, Math.round(note.midi));
      maximum = Math.max(maximum, Math.round(note.midi));
    }
    for (const point of [...(track()?.contour ?? []), ...(vocalTrack() !== track() ? vocalTrack()?.contour ?? [] : [])]) {
      if (point.frequency_hz !== null && point.frequency_hz > 0) {
        const midi = Math.round(69 + 12 * Math.log2(point.frequency_hz / 440));
        minimum = Math.min(minimum, midi);
        maximum = Math.max(maximum, midi);
      }
    }
    const low = Number.isFinite(minimum) ? Math.max(0, minimum + shiftBounds().min - OCTAVE - AXIS_PADDING) : 48;
    const high = Number.isFinite(maximum) ? Math.min(127, maximum + shiftBounds().max + OCTAVE + AXIS_PADDING) : 72;
    return Array.from({ length: high - low + 1 }, (_, index) => high - index);
  });
  const sourceClock = (label = reference()) => label === "song" && !hasOutput("song");
  const referenceUrl = (label = reference()) => {
    const ref = output(label);
    const url = ref ? resultUrl(ref.work_id, ref.label, ref.revision)
      : label === "song" && props.originalWorkId !== null ? originalUrl(props.originalWorkId)
        : label === "vocals" && (recoveredVocals() || props.job.has_pitch_vocals)
          ? pitchVocalsUrl(props.job.id, props.job.result_revision) : undefined;
    return url ? playbackUrl(url) : undefined;
  };
  const referenceLabel = () => reference() === "song"
    ? hasOutput("song") ? "Transformed full song (not isolated vocals)" : "Original full song (unchanged, not isolated vocals)"
    : reference() === "vocals" ? `Just vocals (all vocal parts) · ${displayOutputLabel("vocals", props.job.options)}`
      : output(reference())?.display_name ?? displayOutputLabel(reference(), props.job.options);
  const recoverVocals = async () => {
    setRecoveringVocals(true);
    setRecoveryError("");
    try {
      await recoverPitchVocals(props.job.id);
      setRecoveredVocals(true);
      changeReference("vocals");
    } catch (error) {
      setRecoveryError(error instanceof Error ? error.message : "Cached vocals could not be recovered.");
    } finally {
      setRecoveringVocals(false);
    }
  };
  const [activeSourceClock, setActiveSourceClock] = createSignal(sourceClock());
  const toAudioTime = (seconds: number, label?: string) => (label === undefined ? activeSourceClock() : sourceClock(label)) ? seconds * analysis().tempo_percent / 100 : seconds;
  const fromAudioTime = (seconds: number) => activeSourceClock() ? seconds / (analysis().tempo_percent / 100) : seconds;
  const [mediaDuration, setMediaDuration] = createSignal(0);
  const syncMediaDuration = () => setMediaDuration(audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0);
  const [activeSlot, setActiveSlot] = createSignal(0);
  const sources = [createSignal({ url: referenceUrl() }), createSignal<{ url: string | undefined }>({ url: undefined })] as const;
  const slots: HTMLAudioElement[] = [];
  let pending: { slot: number; label: string; phase: "loading" | "seeking" | "playing"; wasPlaying: boolean; learningEntry: boolean; timingEntry: boolean } | undefined;
  let nativeSeekPending = false;
  let internalSeekTime: number | null = null;
  const setAudioTime = (seconds: number) => {
    // Browsers may emit seeking even when assigning the current time.
    internalSeekTime = seconds;
    metronome?.cancel();
    audio.currentTime = seconds;
  };
  const cancelReference = (restorePlayback = true) => {
    const previous = pending;
    setPendingReference(null);
    pending = undefined;
    if (!previous) return;
    const discarded = slots[previous.slot];
    discarded.pause();
    discarded.removeAttribute("src");
    discarded.load();
    sources[previous.slot][1]({ url: undefined });
    if (restorePlayback && previous.wasPlaying && audio.paused
      && !Array.from(document.querySelectorAll("audio")).some(item => item !== audio && !item.paused)) {
      const old = audio;
      void old.play().catch(error => {
        if (audio === old) setPlaybackError(error instanceof Error ? error.message : "Playback could not be resumed.");
      });
    }
  };
  const referenceFailed = (candidate: NonNullable<typeof pending>, error: unknown) => {
    if (pending !== candidate) return;
    cancelReference(!candidate.learningEntry);
    if (candidate.learningEntry) setLearningLoading(false);
    if (candidate.timingEntry) stopTiming();
    setReferenceError(error instanceof Error || error instanceof DOMException
      ? error.message : "This reference audio could not be played.");
  };
  const promoteReference = (candidate: NonNullable<typeof pending>) => {
    if (pending !== candidate) return;
    const previous = audio;
    const oldSlot = activeSlot();
    pending = undefined;
    setPendingReference(null);
    setPlaybackLoading(false);
    playAttempt++;
    trace.break();
    loadedReferenceUrl = referenceUrl(candidate.label);
    setActiveSourceClock(sourceClock(candidate.label));
    stopPlaybackClock();
    previous.pause();
    audio = slots[candidate.slot];
    audio.volume = previous.volume;
    audio.muted = previous.muted;
    setActiveSlot(candidate.slot);
    previous.removeAttribute("src");
    previous.load();
    sources[oldSlot][1]({ url: undefined });
    setReference(candidate.label);
    setSelectedNote(null);
    dismissTooltip();
    if (candidate.learningEntry) setLearningLoading(false);
    syncMediaDuration();
    internalSeekTime = null;
    nativeSeekPending = false;
    setSeeking(false);
    setPlaybackError("");
    setReferenceError("");
    syncNativePlayback();
    updatePosition();
    if (!audio.paused) {
      startPlaybackClock();
      setMediaAdvancing(audio.readyState >= 3 && !audio.seeking);
    }
    if (candidate.timingEntry) startTimingCompanion();
  };
  const prepareReference = (index: number) => {
    const candidate = pending;
    if (!candidate || candidate.slot !== index || candidate.phase === "playing") return;
    const target = slots[index];
    if (target.readyState < 1) return;
    const current = Math.max(0, Math.min(analysis().duration_s, fromAudioTime(audio.currentTime)));
    const requestedTime = toAudioTime(current, candidate.label);
    const shouldPlay = candidate.learningEntry ? candidate.wasPlaying : !audio.paused && !audio.ended;
    if (Number.isFinite(target.duration)
      && (requestedTime > target.duration || (shouldPlay && requestedTime >= target.duration))) {
      referenceFailed(candidate, new Error("This background does not cover the current playback position."));
      return;
    }
    const targetTime = requestedTime;
    if (target.seeking) return;
    if (Math.abs(target.currentTime - targetTime) > 0.08) {
      candidate.phase = "seeking";
      try {
        target.currentTime = targetTime;
      } catch (error) {
        referenceFailed(candidate, error);
      }
      return;
    }
    if (target.readyState < (shouldPlay ? 3 : 2)) return;
    target.volume = audio.volume;
    target.muted = audio.muted;
    if (!shouldPlay) {
      promoteReference(candidate);
      return;
    }
    candidate.phase = "playing";
    candidate.wasPlaying = true;
    void target.play().then(() => promoteReference(candidate), error => referenceFailed(candidate, error));
  };
  const changeReference = (label: string, learningIntent?: boolean, timingEntry = false, force = false) => {
    if ((karaokeFullscreen() === "learning" || karaokeFullscreen() === "timing") && label !== "instruments") return;
    cancelReference();
    if (label === reference() && !force) return;
    const url = referenceUrl(label);
    if (!url) return;
    const slot = 1 - activeSlot();
    metronome?.cancel();
    pending = { slot, label, phase: "loading", wasPlaying: learningIntent ?? false, learningEntry: learningIntent !== undefined, timingEntry };
    setPendingReference(label);
    setPlaybackError("");
    setReferenceError("");
    sources[slot][1]({ url });
    slots[slot].load();
  };
  let loadedReferenceUrl = referenceUrl();
  let loadedVocalUrl = referenceUrl("vocals");
  createEffect(() => {
    const currentUrl = referenceUrl(untrack(reference));
    const vocalUrl = referenceUrl("vocals");
    const changed = currentUrl !== loadedReferenceUrl;
    const practiceChanged = (changed || vocalUrl !== loadedVocalUrl) && untrack(karaokeFullscreen) === "timing";
    loadedVocalUrl = vocalUrl;
    if (practiceChanged) {
      cancelReference(false);
      audio?.pause();
      stopTiming();
      setKaraokeFullscreen(null);
    }
    if (!changed) {
      if (practiceChanged) setReferenceError("Timing practice stopped because its audio changed. Open it again to use the updated tracks.");
      return;
    }
    loadedReferenceUrl = currentUrl;
    if (currentUrl) changeReference(reference(), undefined, false, true);
    else {
      const fallback = hasSong() ? "song" : hasVocals() ? "vocals"
        : hasOutput("instruments") ? "instruments" : hasOutput("drums-vocals") ? "drums-vocals"
          : hasOutput("drums") ? "drums" : otherReferences()[0]?.identity;
      if (fallback) changeReference(fallback);
      else {
        cancelReference(false);
        audio?.pause();
        sources[activeSlot()][1]({ url: undefined });
      }
    }
    if (practiceChanged) setReferenceError("Timing practice stopped because its audio changed. Open it again to use the updated tracks.");
  });
  function stopTiming() {
    setTimingStarting(false);
    timingAudio?.dispose();
    timingAudio = undefined;
    setTimingReady(false);
    setLearningLoading(false);
  }
  function playTiming(session: TimingAudio) {
    const player = audio;
    const attempt = ++playAttempt;
    setTimingStarting(true);
    void session.play().then(() => {
      if (session === timingAudio && player === audio && attempt === playAttempt) setTimingStarting(false);
    }, error => {
      if (session !== timingAudio || player !== audio || attempt !== playAttempt) return;
      setTimingStarting(false);
      setReferenceError(error instanceof Error ? error.message : "Timing practice audio could not be played.");
    });
  }
  function startTimingCompanion() {
    const session = timingAudio;
    if (!session || karaokeFullscreen() !== "timing") return;
    const vocal = referenceUrl("vocals");
    if (!vocal) return;
    const preparation = session.prepare(audio, vocal);
    if (audio.readyState < 1) { audio.preload = "auto"; audio.load(); }
    void preparation.then(() => {
      if (session !== timingAudio || karaokeFullscreen() !== "timing") return;
      setLearningLoading(false);
      setTimingReady(true);
      if (timingWantsPlay) playTiming(session);
    }, error => {
      if (session === timingAudio) {
        setLearningLoading(false);
        setTimingReady(false);
        setReferenceError(error instanceof Error ? error.message : "Timing practice audio could not be loaded.");
      }
    });
  }
  const openTiming = (trigger: HTMLButtonElement) => {
    if (!hasOutput("instruments") || (!hasOutput("vocals") && !hasVocals()) || timingLines().length === 0 || !audio) return;
    if (karaokeFullscreen() === "timing") return;
    setLoop(null);
    setLoopDraft(null);
    keyboardLoopAnchor = undefined;
    stopTiming();
    fullscreenReturnFocus = trigger;
    timingWantsPlay = !audio.paused || Boolean(pending?.wasPlaying);
    playAttempt++;
    cancelReference(false);
    setPosition(fromAudioTime(audio.currentTime));
    audio.pause();
    setTimingLevel(FULL_TIMING_LEVEL);
    setTimingVolume(DEFAULT_TIMING_VOLUME);
    setTimingReady(false);
    setReferenceError("");
    setPlaybackError("");
    setKaraokeFullscreen("timing");
    try {
      const lines = timingLines();
      timingAudio = new TimingAudio(lines, timingSelection(lines), error => {
        if (karaokeFullscreen() === "timing") {
          setReferenceError(error instanceof Error ? error.message : "Timing practice audio could not be played.");
        }
      }, timingOutput ??= new TimingAudioOutput(error => {
        setReferenceError(error instanceof Error ? error.message : "Practice audio output could not be resumed.");
      }));
      setLearningLoading(true);
      if (reference() === "instruments") startTimingCompanion();
      else changeReference("instruments", false, true);
    } catch (error) {
      stopTiming();
      setReferenceError(error instanceof Error ? error.message : "Timing practice audio is unavailable.");
    }
  };
  const openLearning = (trigger: HTMLButtonElement) => {
    if (!hasOutput("instruments") || !audio) return;
    setLoop(null);
    setLoopDraft(null);
    keyboardLoopAnchor = undefined;
    fullscreenReturnFocus = trigger;
    setLearningHint("full");
    if (reference() !== "instruments" || pending) {
      const wasPlaying = !audio.paused || Boolean(pending?.wasPlaying);
      playAttempt++;
      cancelReference(false);
      setPosition(fromAudioTime(audio.currentTime));
      audio.pause();
      if (reference() !== "instruments") {
        setLearningLoading(true);
        changeReference("instruments", wasPlaying);
      } else if (wasPlaying) {
        void audio.play().catch(error => setPlaybackError(error instanceof Error ? error.message : "Playback could not be resumed."));
      }
    }
    setKaraokeFullscreen("learning");
  };
  const closeKaraokeFullscreen = () => {
    if (karaokeFullscreen() === "timing") { cancelReference(false); stopTiming(); }
    if (learningLoading()) {
      cancelReference(false);
      setLearningLoading(false);
    }
    setKaraokeFullscreen(null);
  };
  const learningBlocked = () => (karaokeFullscreen() === "learning" && (learningLoading() || reference() !== "instruments"))
    || (karaokeFullscreen() === "timing" && !timingReady());
  const seek = (seconds: number, maximum = analysis().duration_s) => {
    trace.break();
    const next = Math.max(0, Math.min(maximum, seconds));
    setSeekRevision(value => value + 1);
    if (audio && Math.abs(audio.currentTime - toAudioTime(next)) > 0.001) setSeeking(true);
    setPosition(next);
    if (audio) setAudioTime(toAudioTime(next));
  };
  const mediaLimit = () => mediaDuration() || toAudioTime(analysis().duration_s);
  const seekMedia = (seconds: number) => {
    if (learningBlocked()) return;
    const limit = mediaLimit();
    seek(fromAudioTime(Math.max(0, Math.min(limit, seconds))), fromAudioTime(limit));
  };
  let consumedLyricSeek = 0;
  createEffect(() => {
    const request = props.lyricSeek;
    if (!request || request.token === consumedLyricSeek) return;
    consumedLyricSeek = request.token;
    cancelReference(false);
    setLoop(null);
    setLoopDraft(null);
    keyboardLoopAnchor = undefined;
    seek(request.seconds, Math.min(analysis().duration_s, fromAudioTime(mediaLimit())));
  });
  const skipMedia = (seconds: number) => seekMedia((audio?.currentTime ?? toAudioTime(position())) + seconds);
  const resumeFollow = () => {
    cancelSettling();
    activePointer = null;
    touching = false;
    heldScrollKeys.clear();
    userScroll = false;
    legacyScroll = false;
    userScrolled = false;
    returnedToPlayhead = false;
    scrollSettled = false;
    setFollow(true);
    setBrowsing(false);
    setVerticalBrowsing(false);
    if (!viewport?.isConnected || !audio || !Number.isFinite(audio.currentTime)) return;
    const current = fromAudioTime(audio.currentTime);
    setPosition(current);
    moveViewport(AXIS_WIDTH + current * zoom() - viewport.clientWidth * 0.25);
    followVerticalPitch(current);
    viewport.focus();
  };
  let rulerGesture: { pointer: number; x: number; y: number; start: number; moved: boolean } | undefined;
  let suppressRulerClick = false;
  const rulerTime = (clientX: number, ruler: HTMLDivElement) =>
    Math.max(0, Math.min(analysis().duration_s, fromAudioTime(mediaLimit()),
      (clientX - ruler.getBoundingClientRect().left - AXIS_WIDTH) / zoom()));
  const seekRuler = (event: MouseEvent & { currentTarget: HTMLDivElement }) => {
    if (suppressRulerClick) { suppressRulerClick = false; return; }
    if (event.clientX < viewport.getBoundingClientRect().left + viewport.clientLeft + AXIS_WIDTH) return;
    setLoop(null);
    keyboardLoopAnchor = undefined;
    seek(rulerTime(event.clientX, event.currentTarget));
  };
  const togglePlayback = () => {
    if (!referenceUrl() || learningBlocked()) return;
    if (karaokeFullscreen() === "timing") {
      if (!audio.paused) audio.pause();
      else {
        setReferenceError("");
        if (timingAudio) playTiming(timingAudio);
      }
      return;
    }
    if (pending?.phase === "playing") {
      cancelReference(false);
      syncNativePlayback();
      return;
    }
    const attempt = ++playAttempt;
    if (!audio.paused) { setPlaybackLoading(false); audio.pause(); }
    else {
      setReferenceError("");
      setPlaybackError("");
      const player = audio;
      setPlaybackLoading(true);
      void player.play().then(() => {
        if (attempt === playAttempt && audio === player) setPlaybackLoading(false);
      }, (error: unknown) => {
        if (attempt !== playAttempt || audio !== player) return;
        setPlaybackLoading(false);
        // Native pause/load can interrupt a pending play without a media failure.
        if (error instanceof DOMException && error.name === "AbortError" && player.paused) return;
        setPlaybackError(error instanceof Error || error instanceof DOMException
          ? error.message : "This reference audio could not be played.");
      });
    }
  };
  const togglePlaybackKey = (event: KeyboardEvent): boolean => {
    const target = event.target;
    const element = target instanceof Element ? target : null;
    if (event.key !== " " || event.defaultPrevented || event.isComposing || event.keyCode === 229
      || event.ctrlKey || event.metaKey || event.altKey
      || (element instanceof HTMLElement && element.isContentEditable)
      || element?.closest("input, textarea, select, button, a, [contenteditable]:not([contenteditable='false']), [role='button'], .timeline-karaoke-pitches")
      || (element?.closest("[role='slider']") && !element.closest(".pitch-ruler"))) return false;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) togglePlayback();
    return true;
  };
  const seekRulerKey = (event: KeyboardEvent) => {
    if (togglePlaybackKey(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setLoop(null);
      setLoopDraft(null);
      keyboardLoopAnchor = undefined;
      return;
    }
    const next = event.key === "Home" ? 0 : event.key === "End" ? analysis().duration_s
      : event.key === "ArrowRight" || event.key === "ArrowUp" ? position() + 1
        : event.key === "ArrowLeft" || event.key === "ArrowDown" ? position() - 1
          : event.key === "PageUp" ? position() + 10 : event.key === "PageDown" ? position() - 10 : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) {
      keyboardLoopAnchor ??= position();
      const end = Math.max(0, Math.min(analysis().duration_s, fromAudioTime(mediaLimit()), next));
      const start = Math.min(keyboardLoopAnchor, end);
      setLoop(start < Math.max(keyboardLoopAnchor, end) ? { start, end: Math.max(keyboardLoopAnchor, end) } : null);
      seek(end);
    } else {
      keyboardLoopAnchor = undefined;
      seek(next);
    }
  };
  const selectNote = (note: PitchNoteDTO) => {
    setSelectedNote(note);
    setSelectedWord(null);
    seek(note.start_s);
  };
  const noteDescription = (note: PitchNoteDTO) => {
    const bass = bassNotes().includes(note);
    const pitch = note.cents === null ? "" : `, ${note.cents >= 0 ? "+" : ""}${note.cents} cents`;
    const time = `${timeLabel(note.start_s)}–${timeLabel(note.end_s)}`;
    if (bass) return `${note.note}${pitch}; ${time}${note.confidence === null ? "" : `; confidence ${Math.round(note.confidence * 100)}%`}`;
    return note.confidence === null
      ? `${note.note}; ${time}; estimated pitch, unverified`
      : `${note.note}${pitch}; ${time}; measured center ${note.frequency_hz.toFixed(1)} Hz; confidence quality ${Math.round(note.confidence * 100)}% (not a calibrated probability)`;
  };
  const changeZoom = (next: number) => {
    const old = zoom();
    const center = viewport ? (viewport.scrollLeft + viewport.clientWidth / 2 - AXIS_WIDTH) / old : 0;
    setZoom(next);
    if (viewport) moveViewport(center * next - viewport.clientWidth / 2 + AXIS_WIDTH);
  };
  createEffect(() => {
    track()?.label;
    cancelVerticalFollow();
    dismissTooltip();
    setSelectedNote(null);
    setSelectedWord(null);
  });
  let initialRegisterCentered = false;
  createEffect(() => {
    if (initialRegisterCentered) return;
    // Center on the vocal register even when an instrumental track is selected.
    const target = vocalTrack() ?? track();
    const pitches = (target?.notes ?? []).map(note => note.midi);
    // Continuous contour samples are not note events and must not steer the camera.
    pitches.sort((left, right) => left - right);
    if (!viewport || pitches.length === 0 || untrack(() => browsing() || verticalBrowsing() || gestureActive())) return;
    initialRegisterCentered = true;
    const middle = pitches[Math.floor(pitches.length / 2)];
    const rowCenter = 32 + (rows()[0] - middle + 0.5) * ROW_HEIGHT;
    const availableHeight = viewport.clientHeight - (hasWordLane() ? 64 : 0) - (lyricLines().length ? 64 : 0);
    moveViewport(viewport.scrollLeft, rowCenter - availableHeight / 2);
  });
  const followVerticalPitch = (time: number) => {
    if (!viewport || !follow() || browsing() || verticalBrowsing() || gestureActive() || (userScroll && userScrolled)) return;
    const active: number[] = [];
    const vocal = vocalTrack();
    const targetNotes = vocal ? vocal.notes : notes();
    const forecast = audio && !audio.paused
      ? fromAudioTime(toAudioTime(time) + VERTICAL_LOOKAHEAD_SECONDS * audio.playbackRate) : time;
    const range = loop();
    const loopEnd = range && time >= range.start ? range.end : Infinity;
    let nextOnset = Infinity;
    for (const note of targetNotes) {
      if (note.start_s > time && note.start_s <= forecast && note.start_s < loopEnd) nextOnset = Math.min(nextOnset, note.start_s);
    }
    const targetTime = Number.isFinite(nextOnset) ? nextOnset : time;
    for (const note of targetNotes) {
      if (note.start_s <= targetTime && targetTime < note.end_s) active.push(Math.round(note.midi + (vocal ? referenceShift() : 0)));
    }
    if (!active.length) { cancelVerticalFollow(); return; }
    const usable = Math.max(0, viewport.clientHeight - 32 - (hasWordLane() ? 64 : 0) - (lyricLines().length ? 64 : 0));
    if (!usable) { cancelVerticalFollow(); return; }
    const low = Math.min(...active), high = Math.max(...active);
    const fits = (high - low + 1) * ROW_HEIGHT <= usable * VERTICAL_VISIBLE_FRACTION;
    const center = fits ? (low + high) / 2
      : active.sort((left, right) => left - right)[Math.floor((active.length - 1) / 2)];
    const top = (rows()[0] - (fits ? high : center)) * ROW_HEIGHT;
    const bottom = (rows()[0] - (fits ? low : center) + 1) * ROW_HEIGHT;
    const margin = usable * (1 - VERTICAL_VISIBLE_FRACTION) / 2;
    const inside = (scrollTop: number) => top >= scrollTop + margin && bottom <= scrollTop + usable - margin;
    if (verticalFrame !== undefined && verticalTarget !== undefined && inside(verticalTarget)) return;
    if (inside(viewport.scrollTop)) { cancelVerticalFollow(); return; }
    const target = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight,
      (rows()[0] - center + 0.5) * ROW_HEIGHT - usable / 2));
    if (verticalTarget !== undefined && Math.abs(verticalTarget - target) < 1) return;
    cancelVerticalFollow();
    verticalTarget = target;
    const start = viewport.scrollTop;
    if (Math.abs(start - target) < 1) return;
    const began = performance.now();
    const animate = (now: number) => {
      if (!viewport || !follow() || browsing() || verticalBrowsing() || gestureActive() || (userScroll && userScrolled)) {
        cancelVerticalFollow(); return;
      }
      const progress = Math.min(1, Math.max(0, (now - began) / 250));
      moveViewport(viewport.scrollLeft, start + (target - start) * (1 - (1 - progress) ** 3));
      if (progress < 1) verticalFrame = requestAnimationFrame(animate);
      else verticalFrame = undefined;
    };
    verticalFrame = requestAnimationFrame(animate);
  };
  const updatePosition = () => {
    const next = fromAudioTime(audio.currentTime);
    setPosition(next);
    if (!audio.paused || audio.seeking || seeking() || nativeSeekPending) followVerticalPitch(next);
    // Armed input alone is not movement (for example a subpixel wheel delta).
    // Observe pending physical movement before any auto-follow write.
    if (nativeSeekPending) {
      if (viewport) {
        const x = AXIS_WIDTH + next * zoom();
        moveViewport(x - viewport.clientWidth * 0.25);
      }
    } else if (follow() && !browsing() && !gestureActive() && !(userScroll && userScrolled) && !audio.paused && viewport) {
      const x = AXIS_WIDTH + next * zoom();
      const forwardBoundary = viewport.scrollLeft + AXIS_WIDTH + (viewport.clientWidth - AXIS_WIDTH) * 0.75;
      if (x > forwardBoundary || x < viewport.scrollLeft + AXIS_WIDTH) {
        moveViewport(x - AXIS_WIDTH - 30);
      }
    }
  };
  let metronomeGrid = analysis().beat_grid;
  createEffect(() => {
    const grid = analysis().beat_grid;
    loop();
    metronome?.cancel();
    if (grid !== metronomeGrid) {
      metronomeGrid = grid;
      metronomeGeneration++;
      metronome?.dispose();
      metronome = undefined;
      setMetronomeEnabled(false);
    }
  });
  const toggleMetronome = () => {
    if (metronomeEnabled()) {
      metronomeGeneration++;
      metronome?.dispose();
      metronome = undefined;
      setMetronomeEnabled(false);
      return;
    }
    const grid = analysis().beat_grid;
    if (!grid?.beats.length) return;
    const generation = ++metronomeGeneration;
    setMetronomeError("");
    try {
      const context = new AudioContext();
      metronome = new BeatMetronome(context, grid.beats);
      metronome.setVolume(metronomeVolume() / 100);
      setMetronomeEnabled(true);
      void context.resume().catch(error => {
        if (generation !== metronomeGeneration) return;
        metronome?.dispose();
        metronome = undefined;
        setMetronomeEnabled(false);
        setMetronomeError(error instanceof Error ? error.message : "Could not start metronome audio.");
      });
    } catch (error) {
      setMetronomeEnabled(false);
      setMetronomeError(error instanceof Error ? error.message : "Could not start metronome audio.");
    }
  };

  const BackgroundControls = () => (
        <div role="group" aria-label="Pitch background audio" aria-busy={Boolean(pendingReference())} aria-describedby={!hasOutput("instruments") || !hasOutput("drums") || !hasOutput("drums-vocals") || !hasOutput("bass") || !hasOutput("bass-vocals") || !hasOutput("drums-bass-vocals") ? backgroundHelpId : undefined}
          class="pitch-background-controls flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <span>Background audio</span>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "song" ? "secondary" : "outline"} aria-pressed={reference() === "song"} disabled={!hasSong()} onClick={() => changeReference("song")}>Full song</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "vocals" ? "secondary" : "outline"} aria-pressed={reference() === "vocals"} disabled={!hasVocals()} onClick={() => changeReference("vocals")}>Just vocals</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "instruments" ? "secondary" : "outline"} aria-pressed={reference() === "instruments"} disabled={!hasOutput("instruments")} onClick={() => changeReference("instruments")}>{displayOutputLabel("Instruments", props.job.options)}</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "drums" ? "secondary" : "outline"} aria-pressed={reference() === "drums"} disabled={!hasOutput("drums")} onClick={() => changeReference("drums")}>{displayOutputLabel("Drums only", props.job.options)}</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "drums-vocals" ? "secondary" : "outline"} aria-pressed={reference() === "drums-vocals"} disabled={!hasOutput("drums-vocals")} onClick={() => changeReference("drums-vocals")}>{displayOutputLabel("Drums + Vocals", props.job.options)}</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "bass" ? "secondary" : "outline"} aria-pressed={reference() === "bass"} disabled={!hasOutput("bass")} onClick={() => changeReference("bass")}>{displayOutputLabel("Bass", props.job.options)}</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "bass-vocals" ? "secondary" : "outline"} aria-pressed={reference() === "bass-vocals"} disabled={!hasOutput("bass-vocals")} onClick={() => changeReference("bass-vocals")}>{displayOutputLabel("Bass + Vocals", props.job.options)}</Button>
          <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === "drums-bass-vocals" ? "secondary" : "outline"} aria-pressed={reference() === "drums-bass-vocals"} disabled={!hasOutput("drums-bass-vocals")} onClick={() => changeReference("drums-bass-vocals")}>Drums + Bass + Vocals</Button>
          <For each={otherReferences()}>{item => <Button type="button" class="h-auto min-h-11 max-w-full whitespace-normal" variant={reference() === item.identity ? "secondary" : "outline"} aria-pressed={reference() === item.identity} onClick={() => changeReference(item.identity)}>{item.display_name}</Button>}</For>
          <Show when={pendingReference()}><span class="pitch-loading-overlay" role="status"><span class="pitch-loading-spinner" aria-hidden="true" />Loading background audio…</span></Show>
        </div>
  );
  const changeReferencePitch = (delta: number) => {
    setReferenceShift(value => Math.max(shiftBounds().min, Math.min(shiftBounds().max, value + delta)));
    setSelectedNote(null);
    dismissTooltip();
  };
  const changeTimingLevel = (level: TimingHintLevel) => {
    setTimingLevel(level);
    timingAudio?.setLevel(level);
  };
  const changeTimingVolume = (volume: number) => {
    setTimingVolume(volume);
    timingAudio?.setVolume(volume / 100);
  };
  const TransportControls = (control: { fullscreen?: boolean }) => (
        <div class="pitch-transport" role="group" aria-label="Timeline playback">
          <div class="pitch-skip-controls">
          <Show when={!control.fullscreen}>
            <Tooltip text="Lower displayed reference pitch one semitone; backing audio is unchanged"><TooltipButton type="button" variant="outline" aria-label="Lower reference pitch one semitone" disabled={referenceShift() <= shiftBounds().min} onClick={() => changeReferencePitch(-1)}>−1 ♫</TooltipButton></Tooltip>
          </Show>
          <Show when={control.fullscreen && karaokeFullscreen() === "learning"}>
            <Button type="button" variant="outline" class="min-h-11" disabled={learningHint() === "full"} onClick={() => setLearningHint(HINT_LEVELS[HINT_LEVELS.indexOf(learningHint()) - 1])}>More hints</Button>
          </Show>
          <Show when={control.fullscreen && karaokeFullscreen() === "timing"}>
            <Button type="button" variant="outline" class="min-h-11" disabled={timingLevel() === FULL_TIMING_LEVEL} onClick={() => changeTimingLevel((timingLevel() + 1) as TimingHintLevel)}>More hints</Button>
          </Show>
          <Tooltip text="Back 5 seconds"><TooltipButton type="button" variant="outline" aria-label="Back 5 seconds" disabled={learningBlocked()} onClick={() => skipMedia(-5)}>−5 s</TooltipButton></Tooltip>
          <Button type="button" variant="outline" aria-label={nativePaused() ? "Play" : "Pause"} aria-busy={playbackLoading() || timingStarting()} disabled={!referenceUrl() || learningBlocked()} onClick={togglePlayback}>
            <Show when={playbackLoading() || timingStarting()} fallback={<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
              <Show when={nativePaused()} fallback={<><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></>}>
                <path d="M7 3v18l15-9z" />
              </Show>
            </svg>}><span class="pitch-loading-spinner" aria-hidden="true" /></Show>
          </Button>
          <span class="sr-only" role="status">{playbackLoading() || timingStarting() ? "Loading playback" : ""}</span>
          <Tooltip text="Forward 5 seconds"><TooltipButton type="button" variant="outline" aria-label="Forward 5 seconds" disabled={learningBlocked()} onClick={() => skipMedia(5)}>+5 s</TooltipButton></Tooltip>
          <Show when={!control.fullscreen}>
            <Tooltip text="Raise displayed reference pitch one semitone; backing audio is unchanged"><TooltipButton type="button" variant="outline" aria-label="Raise reference pitch one semitone" disabled={referenceShift() >= shiftBounds().max} onClick={() => changeReferencePitch(1)}>+1 ♫</TooltipButton></Tooltip>
          </Show>
          <Show when={control.fullscreen && karaokeFullscreen() === "learning"}>
            <Button type="button" variant="outline" class="min-h-11" disabled={learningHint() === "hidden"} onClick={() => setLearningHint(HINT_LEVELS[HINT_LEVELS.indexOf(learningHint()) + 1])}>Less hints</Button>
          </Show>
          <Show when={control.fullscreen && karaokeFullscreen() === "timing"}>
            <Button type="button" variant="outline" class="min-h-11" disabled={timingLevel() === 0} onClick={() => changeTimingLevel((timingLevel() - 1) as TimingHintLevel)}>Less hints</Button>
          </Show>
          </div>
          <Show when={control.fullscreen && karaokeFullscreen() === "timing"}>
            <output aria-live="polite">{TIMING_HINT_LABELS[timingLevel()]}</output>
          </Show>
          <Show when={!control.fullscreen}>
            <div class="pitch-transpose-controls" role="group" aria-label="Reference pitch controls">
              <Tooltip text="Lower displayed reference pitch one octave; backing audio is unchanged"><TooltipButton type="button" variant="outline" aria-label="Lower reference pitch one octave" disabled={referenceShift() - 12 < shiftBounds().min} onClick={() => changeReferencePitch(-12)}>−12 ♫</TooltipButton></Tooltip>
              <Tooltip text="Raise displayed reference pitch one octave; backing audio is unchanged"><TooltipButton type="button" variant="outline" aria-label="Raise reference pitch one octave" disabled={referenceShift() + 12 > shiftBounds().max} onClick={() => changeReferencePitch(12)}>+12 ♫</TooltipButton></Tooltip>
              <Tooltip text="Show reference guides one octave above and below"><TooltipTrigger as={Button} type="button" class="min-h-11" variant={octaveGuides() ? "secondary" : "outline"} aria-label="Octave guides" aria-pressed={octaveGuides()} onClick={() => setOctaveGuides(value => !value)}>Octave guides</TooltipTrigger></Tooltip>
              <output class="pitch-transpose-value" aria-live="polite">Reference pitch: {referenceShift() > 0 ? "+" : ""}{referenceShift()} semitones</output>
            </div>
            <p class="pitch-transpose-help">Reference display only; backing audio and downloads are unchanged.</p>
          </Show>
        </div>
  );

  return (
    <section id="karaoke" class="pitch-view" aria-label="Karaoke with pitches" tabIndex={-1} inert={Boolean(karaokeFullscreen())}
      onKeyDown={event => { if (event.target === event.currentTarget) togglePlaybackKey(event); }}>
      <p class="text-sm text-muted-foreground">Pitch: {analysis().pitch_shift_semitones >= 0 ? "+" : ""}{analysis().pitch_shift_semitones} semitones · Tempo: {analysis().tempo_percent}%</p>
      <div class="pitch-controls">
        <label>Vocal stem
          <select aria-label="Pitch vocal stem" value={track()?.label} onChange={event => setTrackLabel(event.currentTarget.value)}>
            <For each={analysis().tracks.filter(item => item.label !== "bass")}>{item => <option value={item.label}>{item.label}</option>}</For>
          </select>
        </label>
        <BackgroundControls />
        <div class="pitch-zoom" role="group" aria-label="Timeline zoom">
          <Button type="button" variant="outline" aria-label="Zoom out melody" disabled={zoom() <= MIN_ZOOM} onClick={() => changeZoom(zoom() - ZOOM_STEP)}>−</Button>
          <label class="pitch-zoom-value">
            <span aria-live="polite">{zoom()} px/s</span>
            <input type="range" aria-label="Melody zoom" min={MIN_ZOOM} max={MAX_ZOOM} step={ZOOM_STEP}
              value={zoom()} onInput={event => changeZoom(event.currentTarget.valueAsNumber)} />
          </label>
          <Button type="button" variant="outline" aria-label="Zoom in melody" disabled={zoom() >= MAX_ZOOM} onClick={() => changeZoom(zoom() + ZOOM_STEP)}>+</Button>
        </div>
        <label class="pitch-follow"><input type="checkbox" checked={follow()} onChange={event => { setFollow(event.currentTarget.checked); cancelVerticalFollow(); if (event.currentTarget.checked) setVerticalBrowsing(false); }} /> Follow playback</label>
        <Show when={analysis().beat_grid?.beats.length}>
          <label class="pitch-follow"><input type="checkbox" checked={showBeats()} onChange={event => setShowBeats(event.currentTarget.checked)} /> Show beat grid</label>
        </Show>
      </div>
      <details>
        <summary>Playback details</summary>
        <Show when={!hasOutput("instruments") || !hasOutput("drums") || !hasOutput("drums-vocals") || !hasOutput("bass") || !hasOutput("bass-vocals") || !hasOutput("drums-bass-vocals")}>
          <p id={backgroundHelpId} class="text-xs text-muted-foreground">Only generated audio is available. Use Add outputs to generate missing backing tracks. Select “Extract instruments” for instruments or “Split drums, bass &amp; other instruments” for the individual stems and their vocal mixes.</p>
        </Show>
        <Show when={!hasVocals() && !props.originalReference}>
          <p class="text-xs text-muted-foreground">This stored job has no vocal listening reference. Recover its already-computed vocals from the cache without rerunning analysis.</p>
        </Show>
        <Show when={activeSourceClock() && analysis().tempo_percent !== 100}>
          <p class="text-xs text-muted-foreground">Original-speed playback uses its original clock, mapped to the output timeline. Select Just vocals for matching transformed playback when available.</p>
        </Show>
      </details>
      <Show when={!hasVocals() && !props.originalReference}>
        <Show when={props.job.has_original} fallback={<p class="text-xs text-muted-foreground">The original audio is unavailable, so cached vocals cannot be recovered.</p>}>
          <Button type="button" variant="outline" disabled={recoveringVocals()} onClick={recoverVocals}>
            {recoveringVocals() ? "Recovering cached vocals…" : "Recover cached vocals"}
          </Button>
        </Show>
        <Show when={recoveryError()}><p role="alert" class="text-sm text-destructive">{recoveryError()}</p></Show>
      </Show>
      <MicrophoneTuner onSample={sampleVoice} musicalKey={activeKey()} leading={
        <div class="pitch-metronome">
          <Tooltip text={analysis().beat_grid?.beats.length ? "Play detected beats as a metronome" : "The metronome becomes available when automatic karaoke beat analysis detects beats."}>
            <TooltipButton type="button" variant={metronomeEnabled() ? "secondary" : "outline"} class="mic-tuner-button" aria-label="Metronome" aria-pressed={metronomeEnabled()} disabled={!analysis().beat_grid?.beats.length} onClick={toggleMetronome}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9 3h6l5 18H4L9 3Z" /><path d="m12 15 5-9M8 18h8" /><circle cx="12" cy="15" r="1" /></svg>
            </TooltipButton>
          </Tooltip>
          <Show when={metronomeEnabled()}>
            <div class="pitch-metronome-panel">
              <Show when={metronomePulse()}>{pulse => <>
                <div class="pitch-metronome-dots" role="group" aria-label="Metronome beat indicators">
                  <For each={pulse().beats}>{(beat, index) => {
                    const active = () => metronomeRunning() && pulse().activeIndex === index();
                    return <span role="img" aria-label={`${beat.is_downbeat ? "Strong beat" : "Beat"} ${index() + 1}`}
                      class="pitch-metronome-dot" classList={{ "pitch-metronome-dot-strong": beat.is_downbeat, "pitch-metronome-dot-active": active() }}
                      data-active={active()} aria-current={active() ? "step" : undefined} />;
                  }}</For>
                </div>
                <Show when={!pulse().meterKnown}><span class="pitch-metronome-help">Bar length unavailable</span></Show>
              </>}</Show>
              <label class="pitch-metronome-volume">
                <span>Volume</span><output>{metronomeVolume()}%</output>
                <input type="range" min="0" max={MAX_METRONOME_VOLUME * 100} step="5" value={metronomeVolume()} aria-label="Metronome volume"
                  onInput={event => { const volume = Number(event.currentTarget.value); setMetronomeVolume(volume); metronome?.setVolume(volume / 100); }} />
              </label>
            </div>
          </Show>
        </div>
      } />
      <Show when={metronomeError()}><p role="alert" class="text-sm text-destructive">{metronomeError()}</p></Show>
      <Show when={analysis().beat_grid?.beats.length} fallback={<p class="text-xs text-muted-foreground">No detected beat grid yet. Beats are analyzed automatically for karaoke.</p>}>
        <p class="pitch-beat-legend text-xs text-muted-foreground">Estimated beats · strong lines are detected downbeats; lighter lines are other beats. Model activation confidence is not a calibrated probability. Model: {analysis().beat_grid?.model}</p>
      </Show>
      <p class="pitch-voice-legend text-xs text-muted-foreground">Your voice</p>
      <Show when={reference() === "bass" || reference() === "bass-vocals" || reference() === "drums-bass-vocals"}><p class="pitch-bass-legend text-xs text-muted-foreground">Bass notes</p></Show>
      <Show when={track()?.contour_model} fallback={<p class="text-xs text-muted-foreground">Dominant-vocal pitch contour is unavailable in this older analysis. Use Add outputs to analyze it.</p>}>
        <p class="pitch-vocal-contour-legend text-xs text-muted-foreground">Detected dominant-vocal pitch</p>
      </Show>
      <Show when={analysis().word_alignment && analysis().words.length === 0}>
        <p class="text-sm text-muted-foreground">No sung words were recognized; pitch notes remain available.</p>
      </Show>
      <p class="pitch-loop-help">Drag on the time ruler to loop a range; click it to clear the loop and seek. On the focused ruler, hold Shift and use the arrow keys to select, or press Escape to clear.</p>
      <Show when={loop()}>{range => <div class="pitch-loop-status" role="status">
        Loop: {timeLabel(range().start)}–{timeLabel(range().end)} output time
        <button type="button" onClick={() => { setLoop(null); keyboardLoopAnchor = undefined; }}>Clear loop</button>
      </div>}</Show>
      <Show when={notes().length === 0 && bassNotes().length === 0 && !(track()?.contour?.length)}>
        <p role="status" class="text-sm text-muted-foreground">No confident voiced notes detected in this stem.</p>
      </Show>
      <Show when={notes().length > 0 || bassNotes().length > 0 || (track()?.contour?.length ?? 0) > 0 || (analysis().beat_grid?.beats.length ?? 0) > 0}>
        <div ref={viewport} class="pitch-viewport" tabIndex={0} role="region" aria-label="Scrollable vocal melody timeline" aria-keyshortcuts="Space"
          onScroll={onTimelineScroll}
          onPointerDown={event => { activePointer = event.pointerId; armUserScroll(); }}
          onTouchStart={() => { touching = true; armUserScroll(); }}
          onWheel={event => {
            if (event.ctrlKey || event.defaultPrevented) {
              if (!userScrolled && !gestureActive()) userScroll = false;
              return;
            }
            const dx = event.shiftKey ? event.deltaY : event.deltaX;
            const dy = event.shiftKey ? 0 : event.deltaY;
            if ((dx < 0 && viewport.scrollLeft > 0) || (dx > 0 && viewport.scrollLeft < viewport.scrollWidth - viewport.clientWidth)
              || (dy < 0 && viewport.scrollTop > 0) || (dy > 0 && viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight)) armUserScroll();
          }}
          onKeyDown={event => {
            if (togglePlaybackKey(event)) return;
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key.startsWith("Arrow") || ["PageUp", "PageDown", "Home", "End"].includes(event.key)) {
              heldScrollKeys.add(event.key);
              armUserScroll();
            }
          }}>
          <div class="pitch-canvas" style={{ width: `${width() + AXIS_WIDTH}px` }}>
            <div class="pitch-ruler" style={{ width: `${width() + AXIS_WIDTH}px` }}
              role="slider" tabIndex={0} aria-label="Pitch timeline position" aria-orientation="horizontal" aria-keyshortcuts="Space Escape Shift+ArrowLeft Shift+ArrowRight"
              aria-valuemin={0} aria-valuemax={analysis().duration_s} aria-valuenow={position()}
              aria-valuetext={`${timeLabel(position())} output time`}
              onClick={seekRuler} onKeyDown={seekRulerKey}
              onPointerDown={event => {
                suppressRulerClick = false;
                if (event.button !== 0 || event.clientX < viewport.getBoundingClientRect().left + viewport.clientLeft + AXIS_WIDTH) return;
                event.stopPropagation();
                rulerGesture = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: rulerTime(event.clientX, event.currentTarget), moved: false };
                event.currentTarget.setPointerCapture?.(event.pointerId);
              }}
              onPointerMove={event => {
                const gesture = rulerGesture;
                if (!gesture || event.pointerId !== gesture.pointer) return;
                if (Math.abs(event.clientX - gesture.x) > 8 || Math.abs(event.clientY - gesture.y) > 8) gesture.moved = true;
                if (gesture.moved) {
                  const end = rulerTime(event.clientX, event.currentTarget);
                  setLoopDraft({ start: Math.min(gesture.start, end), end: Math.max(gesture.start, end) });
                }
              }}
              onPointerUp={event => {
                const gesture = rulerGesture;
                if (!gesture || event.pointerId !== gesture.pointer) return;
                rulerGesture = undefined;
                if (gesture.moved) {
                  const end = rulerTime(event.clientX, event.currentTarget);
                  const start = Math.min(gesture.start, end);
                  setLoop(start < Math.max(gesture.start, end) ? { start, end: Math.max(gesture.start, end) } : null);
                  keyboardLoopAnchor = undefined;
                  suppressRulerClick = true;
                }
                setLoopDraft(null);
              }}
              onPointerCancel={event => {
                if (rulerGesture?.pointer !== event.pointerId) return;
                rulerGesture = undefined;
                setLoopDraft(null);
                suppressRulerClick = true;
              }}>
              <span class="pitch-axis-corner">Note</span>
              <For each={ticks()}>{tick => <span style={{ left: `${AXIS_WIDTH + tick.seconds * zoom()}px` }}>{tick.label}</span>}</For>
            </div>
            <div class="pitch-notes" style={{ height: `${pitchHeight()}px` }}>
              <Show when={loopDraft() ?? loop()}>{range => <div class="pitch-loop-overlay" aria-hidden="true"
                style={{ left: `${AXIS_WIDTH + range().start * zoom()}px`, width: `${(range().end - range().start) * zoom()}px` }}>
                <span class="pitch-loop-marker pitch-loop-start">Start {timeLabel(range().start)}</span>
                <span class="pitch-loop-marker pitch-loop-end">End {timeLabel(range().end)}</span>
              </div>}</Show>
              <div class="pitch-axis" style={{ height: `${pitchHeight()}px` }}>
                <For each={rows()}>{midi => <div classList={{ "pitch-black-key": NOTE_NAMES[((midi % 12) + 12) % 12].includes("#") }} style={{ height: `${ROW_HEIGHT}px` }}>{noteName(midi, activeKey())}</div>}</For>
              </div>
              <svg class="pitch-svg" width={width()} height={pitchHeight()} style={{ left: `${AXIS_WIDTH}px` }} aria-label={`${track()?.label} detected notes`}>
                <For each={rows()}>{(_, index) => <line x1="0" x2={width()} y1={index() * ROW_HEIGHT} y2={index() * ROW_HEIGHT} class="pitch-grid" />}</For>
                <Show when={!showBeats() || !analysis().beat_grid?.beats.length}>
                  <For each={ticks()}>{tick => <line x1={tick.seconds * zoom()} x2={tick.seconds * zoom()} y1="0" y2={pitchHeight()} class="pitch-grid pitch-time-grid" />}</For>
                </Show>
                <Show when={showBeats()}><For each={analysis().beat_grid?.beats ?? []}>{beat =>
                  <line x1={beat.time_s * zoom()} x2={beat.time_s * zoom()} y1="0" y2={pitchHeight()} classList={{ "pitch-beat": true, "pitch-beat-strong": beat.is_downbeat }} data-time={beat.time_s} data-confidence={beat.confidence ?? undefined} pointer-events="none" />
                }</For></Show>
                <g class="pitch-octave-guides" aria-hidden="true" pointer-events="none">
                  <For each={guideNotes()}>{note => {
                    const x = () => note.start_s * zoom();
                    const y = () => (rows()[0] - note.midi) * ROW_HEIGHT + 2;
                    const noteWidth = () => Math.max(2, (note.end_s - note.start_s) * zoom());
                    return <g data-note={note.note}>
                      <rect x={x()} y={y()} width={noteWidth()} height={ROW_HEIGHT - 4} rx="3" />
                      <text x={x() + noteWidth() / 2} y={y() + 14} text-anchor="middle" font-size="12"
                        textLength={Math.min(note.note.length * 7.2, Math.max(1, noteWidth() - 2))} lengthAdjust="spacingAndGlyphs">{note.note}</text>
                    </g>;
                  }}</For>
                </g>
                <For each={[...notes(), ...bassNotes()]}>{note => {
                  const x = () => note.start_s * zoom();
                  const bass = bassNotes().includes(note);
                  const y = () => (rows()[0] - (bass ? Math.round(note.midi) : note.midi)) * ROW_HEIGHT + 2;
                  const noteWidth = () => Math.max(2, (note.end_s - note.start_s) * zoom());
                  return <g class="pitch-note" classList={{ "pitch-note-bass": bass, "pitch-note-unverified": !bass && note.confidence === null, "pitch-note-selected": note === selectedNote() || (selectedWord() !== null && note.word_indices.includes(selectedWord()!)) }} role="button" tabIndex={0}
                    aria-label={`${bassNotes().includes(note) ? "Bass: " : ""}${noteDescription(note)}`} data-note={note.note} data-start={note.start_s} data-end={note.end_s}
                    aria-describedby={tooltip()?.key === note ? tooltipId : undefined}
                    onPointerEnter={event => hoverNote(event, event.currentTarget, note)} onPointerLeave={dismissTooltip}
                    onPointerMove={event => { if (event.pointerType === "mouse" || event.pointerType === "pen") hoverNote(event, event.currentTarget, note); }}
                    onFocus={event => { hoverAnchor = undefined; showNoteTooltip(event.currentTarget, note); }} onBlur={dismissTooltip}
                    onClick={event => { selectNote(note); showNoteTooltip(event.currentTarget, note); }}
                    onKeyDown={event => {
                      if (event.key === "Escape") dismissTooltip();
                      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectNote(note); }
                    }}>
                    <rect x={x()} y={y()} width={noteWidth()} height={ROW_HEIGHT - 4} rx="3" />
                    <text x={x() + noteWidth() / 2} y={y() + 14} text-anchor="middle" font-size="12"
                      textLength={Math.min(note.note.length * 7.2, Math.max(1, noteWidth() - 2))} lengthAdjust="spacingAndGlyphs">{note.note}</text>
                  </g>;
                }}</For>
                <VocalPitchContour samples={track()?.contour ?? []} zoom={zoom()} axisWidth={AXIS_WIDTH}
                  start={visibleLeft() / zoom()} end={(visibleLeft() + Math.max(0, visibleWidth() - AXIS_WIDTH)) / zoom()}
                  referenceShift={referenceShift()} yForMidi={midi => (rows()[0] - midi + 0.5) * ROW_HEIGHT} />
                <svg x={visibleLeft()} y="0" width={Math.max(0, visibleWidth() - AXIS_WIDTH)} height={pitchHeight()} overflow="hidden" aria-hidden="true" pointer-events="none">
                  <path class="pitch-voice-trace" d={(() => {
                    traceRevision();
                    const start = visibleLeft() / zoom();
                    return trace.path(start, start + Math.max(0, visibleWidth() - AXIS_WIDTH) / zoom(), zoom(), rows()[0], ROW_HEIGHT);
                  })()} />
                </svg>
                <line x1={position() * zoom()} x2={position() * zoom()} y1="0" y2={pitchHeight()} class="pitch-playhead" />
              </svg>
            </div>
            <Show when={lyricLines().length > 0}>
              <div class="pitch-lines" classList={{ "pitch-lines-with-words": hasWordLane() }} style={{ width: `${width() + AXIS_WIDTH}px` }} aria-label="Timed lyric lines">
                <Show when={showBeats()}><For each={analysis().beat_grid?.beats ?? []}>{beat =>
                  <span aria-hidden="true" classList={{ "pitch-beat-lane": true, "pitch-beat-lane-strong": beat.is_downbeat }} style={{ left: `${AXIS_WIDTH + beat.time_s * zoom()}px` }} />
                }</For></Show>
                <span class="pitch-word-label">Lines</span>
                <For each={lyricLines()}>{line =>
                  <button type="button" class="pitch-line"
                    style={{ left: `${AXIS_WIDTH + line.start_s * zoom()}px`, width: `${Math.max(4, (line.end_s - line.start_s) * zoom())}px` }}
                    aria-label={`${lyrics.text(line.text)}, lyric line`}
                    aria-describedby={tooltip()?.key === line ? tooltipId : undefined}
                    onPointerEnter={event => hoverWord(event, event.currentTarget, line)} onPointerLeave={dismissTooltip}
                    onPointerMove={event => { if (event.pointerType === "mouse" || event.pointerType === "pen") hoverWord(event, event.currentTarget, line); }}
                    onFocus={event => { hoverAnchor = undefined; showTooltip(event.currentTarget, line, lyrics.text(line.text)); }} onBlur={dismissTooltip}
                    onKeyDown={event => { if (event.key === "Escape") dismissTooltip(); }}
                    onClick={event => { setSelectedWord(null); setSelectedNote(null); seek(line.start_s); showTooltip(event.currentTarget, line, lyrics.text(line.text)); }}>
                    {lyrics.text(line.text)}
                  </button>
                }</For>
              </div>
            </Show>
            <Show when={analysis().word_alignment || analysis().words.length > 0}>
              <div class="pitch-words" style={{ width: `${width() + AXIS_WIDTH}px` }} aria-label="Approximate sung words">
                <Show when={showBeats()}><For each={analysis().beat_grid?.beats ?? []}>{beat =>
                  <span aria-hidden="true" classList={{ "pitch-beat-lane": true, "pitch-beat-lane-strong": beat.is_downbeat }} style={{ left: `${AXIS_WIDTH + beat.time_s * zoom()}px` }} />
                }</For></Show>
                <span class="pitch-word-label">Words<br /><small>≈ timing</small></span>
                <For each={analysis().words}>{(word, index) => {
                  const firstLinked = createMemo(() => notes().find(note => note.word_indices.includes(index())));
                  return <button type="button" class="pitch-word" classList={{ "pitch-word-selected": selectedWord() === index() || (selectedNote()?.word_indices.includes(index()) ?? false), "pitch-word-unlinked": firstLinked() === undefined }}
                    style={{ left: `${AXIS_WIDTH + word.start_s * zoom()}px`, width: `${Math.max(4, (word.end_s - word.start_s) * zoom())}px` }}
                    aria-label={`${word.origin === "asr-extra" ? "ASR-only extra: " : ""}${lyrics.text(word.text)}, approximate word timing`}
                    aria-describedby={tooltip()?.key === word ? tooltipId : undefined}
                    onPointerEnter={event => hoverWord(event, event.currentTarget, word)} onPointerLeave={dismissTooltip}
                    onPointerMove={event => { if (event.pointerType === "mouse" || event.pointerType === "pen") hoverWord(event, event.currentTarget, word); }}
                    onFocus={event => { hoverAnchor = undefined; showTooltip(event.currentTarget, word, lyrics.text(word.text)); }} onBlur={dismissTooltip}
                    onKeyDown={event => { if (event.key === "Escape") dismissTooltip(); }}
                    onClick={event => {
                      setSelectedWord(index()); setSelectedNote(null); seek(firstLinked()?.start_s ?? word.start_s);
                      showTooltip(event.currentTarget, word, lyrics.text(word.text));
                    }}>
                    {lyrics.text(word.text)}
                  </button>;
                }}</For>
              </div>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={tooltip()}>{content => <Portal>
        <div id={tooltipId} role="tooltip" class="pitch-tooltip"
          style={{ left: `${content().x}px`, top: `${content().y}px`, transform: `translate(-50%, ${content().below ? "0" : "-100%"})` }}>
          <Show when={content().note}><div class="pitch-tooltip-note">{content().note}</div></Show>
          <Show when={content().lyrics}><div class="pitch-tooltip-lyrics">{content().lyrics}</div></Show>
        </div>
      </Portal>}</Show>
      <div class="pitch-selection" aria-live="polite">
        <Show when={selectedNote()} fallback={<Show when={selectedWord() === null}><span>Select a note or word for details.</span></Show>}>{note => <>
          <Show when={bassNotes().includes(note())} fallback={<>
            <strong>{note().note}</strong> · <Show when={note().confidence !== null} fallback={<>Estimated pitch, unverified</>}>
              <Show when={note().cents !== null}>{note().cents! >= 0 ? "+" : ""}{note().cents} cents · </Show>Measured center {note().frequency_hz.toFixed(1)} Hz · confidence quality {Math.round(note().confidence! * 100)}% (not a calibrated probability)
            </Show> · {timeLabel(note().start_s)}–{timeLabel(note().end_s)}
          </>}>
            Bass · <strong>{note().note}</strong> · <Show when={note().cents !== null}>{note().cents! >= 0 ? "+" : ""}{note().cents} cents · </Show>{note().frequency_hz.toFixed(1)} Hz{note().confidence === null ? " nominal" : ""} · {timeLabel(note().start_s)}–{timeLabel(note().end_s)}<Show when={note().confidence !== null}> · confidence {Math.round(note().confidence! * 100)}%</Show>
          </Show>
          <Show when={note().word_indices.length > 0}><span> · Approximate words: {note().word_indices.map(index => lyrics.text(analysis().words[index].text)).join(" ")}</span></Show>
        </>}</Show>
        <Show when={selectedWord() !== null}><span>“{lyrics.text(analysis().words[selectedWord()!].text)}” · approximate full-vocal word alignment.</span></Show>
      </div>
      <footer class="pitch-footer">
        <TransportControls />
        <p class="pitch-follow-status" role="status">
          <Show when={follow() && browsing()}>Auto-follow paused while browsing. Scroll back to the playhead to resume.</Show>
          <Show when={follow() && verticalBrowsing() && !browsing()}>Vertical auto-follow paused while browsing.</Show>
        </p>
        <Show when={browsing() || verticalBrowsing() || !follow()}>
          <Button type="button" class="min-h-11" variant="outline" aria-label="Resume timeline auto-follow" onClick={resumeFollow}>Resume auto-follow</Button>
        </Show>
        <Show when={playbackError()}><p role="alert" class="text-sm text-destructive">{playbackError()}</p></Show>
        <Show when={referenceError()}><p role="alert" class="text-sm text-destructive">{referenceError()}</p></Show>
        <TimelineKaraoke job={props.job} position={position()} notes={notes()} trackIndex={trackIndex()} playing={!nativePaused()} seeking={seeking()} seekRevision={seekRevision()} onKeyDown={togglePlaybackKey}
          fontSize={karaokeFontSize()} onFontSize={setKaraokeFontSize} showPitches={karaokePitches()} onShowPitches={setKaraokePitches}
          onFullscreen={openKaraokeFullscreen} onLearning={openLearning} onTiming={openTiming}
          learningUnavailableReason={hasOutput("instruments") ? undefined : "Instruments are unavailable for this job. Run Karaoke with pitches again to include them."}
          timingUnavailableReason={!hasOutput("instruments") || (!hasOutput("vocals") && !hasVocals())
            ? "Timing practice needs both instruments and vocals. Run Karaoke with pitches again to include them."
            : timingLines().length === 0 ? "Timed lyric lines are required for timing practice." : undefined} />
        <Show when={karaokeFullscreen()}>
          <KaraokeFullscreen job={props.job} position={position()} mediaPosition={toAudioTime(position())} mediaDuration={mediaLimit()}
            playing={!nativePaused()} seeking={seeking()} seekRevision={seekRevision()} fontSize={karaokeFontSize()} onFontSize={setKaraokeFontSize}
            learningHint={karaokeFullscreen() === "learning" ? learningHint() : undefined} timingMode={karaokeFullscreen() === "timing"} loading={learningBlocked()}
            timingVolume={timingVolume()} onTimingVolume={changeTimingVolume}
            background={karaokeFullscreen() === "karaoke" ? <BackgroundControls /> : <span>{karaokeFullscreen() === "timing" ? "Instruments + vocals" : "Instruments only"}</span>} activeSource={reference()} transport={<TransportControls fullscreen />}
            error={referenceError() || playbackError()} onSeek={seekMedia} onKeyDown={togglePlaybackKey} onClose={closeKaraokeFullscreen} returnFocus={fullscreenReturnFocus} />
        </Show>
        <For each={[0, 1]}>{index => <Show when={sources[index][0]()} keyed>{source =>
          <audio ref={element => { slots[index] = element; if (index === 0 && !audio) audio = element; }}
            aria-label={`Pitch reference: ${referenceLabel()}`} controls={activeSlot() === index}
            hidden={activeSlot() !== index} preload="auto"
            style={{ display: activeSlot() === index ? "block" : "none" }} class="w-full" src={source.url}
            onSeeking={event => {
              if (event.currentTarget !== audio) return;
              metronome?.cancel();
              trace.break();
              setSeeking(true);
              setSeekRevision(value => value + 1);
              nativeSeekPending = internalSeekTime === null || Math.abs(audio.currentTime - internalSeekTime) > 0.01;
              if (nativeSeekPending) internalSeekTime = null;
            }}
            onPlay={event => {
              if (event.currentTarget !== audio) return;
              setPlaybackLoading(true);
              if (pending?.phase === "playing") cancelReference(false);
              startPlaybackClock();
            }}
            onPlaying={event => { if (event.currentTarget === audio) { setMediaAdvancing(true); setPlaybackLoading(false); } }}
            onWaiting={event => { if (event.currentTarget === audio) { setMediaAdvancing(false); metronome?.cancel(); if (!audio.paused) setPlaybackLoading(true); trace.break(); } }}
            onStalled={event => { if (event.currentTarget === audio) { setMediaAdvancing(false); metronome?.cancel(); } }}
            onPause={event => { if (event.currentTarget === audio) { playAttempt++; setPlaybackLoading(false); setTimingStarting(false); cancelVerticalFollow(); stopPlaybackClock(); } }}
            onEnded={event => {
              if (event.currentTarget !== audio) return;
              const range = loop();
              if (range) {
                const player = audio;
                seek(range.start);
                void player.play().catch(error => {
                  if (audio === player) setPlaybackError(error instanceof Error ? error.message : "Playback could not be resumed.");
                });
              } else { playAttempt++; setPlaybackLoading(false); setTimingStarting(false); cancelVerticalFollow(); stopPlaybackClock(); }
            }}
            onEmptied={event => { if (event.currentTarget === audio) { playAttempt++; setPlaybackLoading(false); setTimingStarting(false); cancelVerticalFollow(); stopPlaybackClock(); } }}
            onError={event => {
              if (event.currentTarget !== slots[index]) return;
              if (event.currentTarget === audio) {
                playAttempt++;
                setTimingStarting(false);
                setPlaybackLoading(false);
                stopPlaybackClock();
                setPlaybackError(audio.error?.message || "This reference audio could not be played.");
              } else if (pending?.slot === index) referenceFailed(pending, new Error(event.currentTarget.error?.message || "This reference audio could not be played."));
            }}
            onLoadedMetadata={event => { if (event.currentTarget === audio) syncMediaDuration(); if (event.currentTarget === slots[index]) prepareReference(index); }}
            onDurationChange={event => { if (event.currentTarget === audio) syncMediaDuration(); }}
            onCanPlay={event => { if (event.currentTarget === slots[index]) prepareReference(index); }}
            onRateChange={event => { if (event.currentTarget === audio) metronome?.cancel(); }}
            onTimeUpdate={event => { if (event.currentTarget === audio) updatePosition(); }}
            onSeeked={event => {
              if (event.currentTarget === audio) {
                updatePosition();
                nativeSeekPending = false;
                internalSeekTime = null;
                setSeeking(false);
              } else if (event.currentTarget === slots[index]) prepareReference(index);
            }} />
        }</Show>}</For>
        <PianoKeyboard notes={notes()} rangeNotes={pianoRangeNotes()} position={position()} playing={!nativePaused()} musicalKey={activeKey()} />
      </footer>
    </section>
  );
};

// History/current-job navigation reuses the parent view. Keep every playback,
// recovery and inspection state local to one job, not one component lifetime.
const PitchView: Component<PitchViewProps> = (props) => (
  <For each={[`${props.job.id}:${props.job.result_revision ?? "legacy"}:${Boolean(props.originalReference)}`]}>
    {() => <LyricDisplayProvider job={props.job}><PitchTimeline job={props.job} outputs={props.outputs} originalWorkId={props.originalWorkId} originalReference={props.originalReference} lyricSeek={props.lyricSeek} /></LyricDisplayProvider>}
  </For>
);

export default PitchView;
