import { batch, createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from "solid-js";
import { createStore } from "solid-js/store";
import type { BooleanOptionKey, JobDTO, SeparationOptions, SongMatch, SongSummary } from "~/api";
import { analyzeKey, audioSettingsError, getSourceMetadata, searchSong, submitJob } from "~/api";
import { Button } from "~/components/button";
import KeyNotes from "~/components/KeyNotes";
import MixBuilder from "~/components/MixBuilder";
import VoiceQuery from "~/components/VoiceQuery";
import SongResults from "~/components/SongResults";
import { Label } from "~/components/label";
import { TextField, TextFieldInput } from "~/components/text-field";
import { displayOutputLabel, expectedPitchStems, expectedStems } from "~/lib/expectedStems";
import { transposeKey } from "~/lib/music";

type SourceMode = "url" | "file" | "search";
type WorkspaceTab = "outputs" | "adjust" | "review";
type AudioOptionKey = "pitch_semitones" | "tempo_percent";
const WORKSPACE_TABS: WorkspaceTab[] = ["outputs", "adjust", "review"];
const OPTION_GROUPS = ["Outputs", "Mixes", "Cleanup", "Splits"] as const;

interface OptionDescriptor {
  key: BooleanOptionKey;
  label: string;
  mobileLabel?: string;
  group: typeof OPTION_GROUPS[number];
}

const PROCESSING_OPTIONS: OptionDescriptor[] = [
  { key: "detect_pitch", label: "Karaoke with pitches", group: "Outputs" },
  { key: "extract_vocals", label: "Extract vocals", group: "Outputs" },
  { key: "extract_instruments", label: "Extract instruments", group: "Outputs" },
  { key: "extract_lyrics", label: "Extract lyrics", group: "Outputs" },
  { key: "extract_pitched_lyrics", label: "Lyrics with pitches", group: "Outputs" },
  { key: "decrowd", label: "Remove crowd noise from instrumental", mobileLabel: "Crowd off instruments", group: "Cleanup" },
  { key: "decrowd_vocals", label: "Remove crowd noise from vocals", mobileLabel: "Crowd off vocals", group: "Cleanup" },
  { key: "dereverb", label: "Dereverb (remove reverb)", mobileLabel: "Remove reverb", group: "Cleanup" },
  { key: "genders", label: "Split by gender (male/female)", mobileLabel: "Male / female", group: "Splits" },
  { key: "lead_backing", label: "Split lead & backing vocals", mobileLabel: "Lead / backing", group: "Splits" },
  { key: "drums", label: "Split drums, bass & other instruments", mobileLabel: "Drums / bass / other", group: "Splits" },
];

// Public selections included by the karaoke feature, not every internal model
// prerequisite. Other output modes retain their independent export choices.
const KARAOKE_INCLUDED_OPTIONS: Partial<Record<BooleanOptionKey, string>> = {
  extract_vocals: "Full vocals are included with Karaoke with pitches for the vocal listening reference.",
  extract_lyrics: "Lyrics are included with Karaoke with pitches for timed word highlighting.",
  extract_pitched_lyrics: "Lyrics with pitches are included with Karaoke with pitches for TXT and ODT downloads.",
  extract_instruments: "Instruments are included with Karaoke with pitches for an instrumental backing track and download.",
  drums: "Drum and bass separation is included with Karaoke with pitches for the Drums, Bass, Drums + Vocals and Bass + Vocals backing tracks. Drums, bass and other instruments are all available as downloads.",
};

const DEFAULT_OPTIONS: SeparationOptions = {
  extract_vocals: false,
  extract_instruments: false,
  extract_lyrics: false,
  detect_pitch: false,
  extract_pitched_lyrics: false,
  mixes: [],
  decrowd: false,
  decrowd_vocals: false,
  dereverb: false,
  genders: false,
  lead_backing: false,
  drums: false,
  pitch_semitones: 0,
  tempo_percent: 100,
};

const SubmitForm: Component<{ onSubmitted: (job: JobDTO | null, songId: number, selectionToken?: number, targetSongId?: number) => void; selectionToken?: () => number; target?: SongSummary | null; onClearTarget?: () => void }> = (props) => {
  const [mode, setMode] = createSignal<SourceMode>("url");
  const [url, setUrl] = createSignal("");
  const [file, setFile] = createSignal<File | null>(null);
  const [query, setQuery] = createSignal("");
  const [songs, setSongs] = createSignal<SongMatch[]>([]);
  const [selectedSongIndex, setSelectedSongIndex] = createSignal(0);
  const song = () => songs()[selectedSongIndex()] ?? null;
  const [searching, setSearching] = createSignal(false);
  const [searchError, setSearchError] = createSignal<string | null>(null);
  const [voiceRevision, setVoiceRevision] = createSignal(0);
  let searchController: AbortController | null = null;
  const invalidateSearch = () => {
    searchController?.abort();
    searchController = null;
    setSearching(false);
    setSearchError(null);
    setSongs([]);
    setSelectedSongIndex(0);
  };
  const editQuery = (value: string) => batch(() => {
    props.onClearTarget?.();
    invalidateSearch();
    setQuery(value.slice(0, 500));
    setVoiceRevision(value => value + 1);
    setError(null);
  });
  const changeMode = (value: SourceMode) => {
    if (mode() === value) return;
    props.onClearTarget?.();
    batch(() => {
      invalidateSearch();
      setMode(value);
      setVoiceRevision(value => value + 1);
      setError(null);
    });
  };
  const findSong = async () => {
    if (searching()) return;
    invalidateSearch();
    setVoiceRevision(value => value + 1);
    setError(null);
    if (!query().trim()) {
      setSearchError("Describe a song or enter its title and artist.");
      return;
    }
    const controller = new AbortController();
    searchController = controller;
    setSearching(true);
    try {
      const result = await searchSong(query(), controller.signal);
      if (!controller.signal.aborted) setSongs(result);
    } catch (err) {
      if (!controller.signal.aborted) setSearchError(err instanceof Error ? err.message : "Song search failed. Try again.");
    } finally {
      if (!controller.signal.aborted) {
        setSearching(false);
        searchController = null;
      }
    }
  };
  onCleanup(() => searchController?.abort());
  const effectiveUrl = () => mode() === "search" ? song()?.url ?? "" : url().trim();
  // Fresh mixes array per form instance so nothing shares DEFAULT_OPTIONS.mixes.
  const [preferences, setOptions] = createStore<SeparationOptions>({ ...DEFAULT_OPTIONS, mixes: [] });
  const lockedOptions = createMemo<typeof KARAOKE_INCLUDED_OPTIONS>(() => preferences.detect_pitch ? KARAOKE_INCLUDED_OPTIONS : {});
  const options = createMemo(() => {
    const effective = { ...preferences };
    for (const key of Object.keys(lockedOptions()) as BooleanOptionKey[]) effective[key] = true;
    return effective;
  });
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [originalKey, setOriginalKey] = createSignal<string | null>(null);
  const [analyzing, setAnalyzing] = createSignal(false);
  const [analyzed, setAnalyzed] = createSignal(false);
  const [analysisError, setAnalysisError] = createSignal<string | null>(null);
  const [sourceTitle, setSourceTitle] = createSignal<string | null>(null);
  const [tab, setTab] = createSignal<WorkspaceTab>("outputs");
  const [mobile, setMobile] = createSignal(false);
  onMount(() => {
    const query = window.matchMedia?.("(max-width: 700px)");
    if (!query) return;
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener("change", update);
    onCleanup(() => query.removeEventListener("change", update));
  });
  const showTab = (next: WorkspaceTab, focus = false) => {
    setTab(next);
    if (focus) document.getElementById(`tab-${next}`)?.focus();
  };

  createEffect(() => {
    const currentUrl = url().trim();
    const currentMode = mode();
    const target = props.target;
    setSourceTitle(null);
    if (target || currentMode !== "url") return;
    try {
      const parsed = new URL(currentUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) return;
    } catch {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void getSourceMetadata(currentUrl, controller.signal)
        .then(result => { if (!controller.signal.aborted) setSourceTitle(result.title); })
        .catch(() => { /* Metadata is optional; submission remains available. */ });
    }, 250);
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });

  createEffect(() => {
    const target = props.target;
    const currentMode = mode();
    const currentUrl = effectiveUrl();
    const currentFile = file();
    setOriginalKey(target?.original_key ?? null);
    setAnalyzed(Boolean(target));
    setAnalyzing(false);
    setAnalysisError(null);
    if (target) return;
    if (currentMode !== "file") {
      try {
        const parsed = new URL(currentUrl);
        if (!["http:", "https:"].includes(parsed.protocol)) return;
      } catch {
        return;
      }
    } else if (!currentFile) return;
    const controller = new AbortController();
    setAnalyzing(true);
    const analyze = async () => {
      try {
        const result = await analyzeKey(
          currentMode !== "file" ? { url: currentUrl } : { file: currentFile! },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setOriginalKey(result.original_key);
        setAnalyzed(true);
      } catch (err) {
        if (controller.signal.aborted) return;
        setAnalysisError(err instanceof Error ? err.message : "Key analysis failed.");
      } finally {
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    };
    const timer = setTimeout(() => { void analyze(); }, currentMode === "url" ? 600 : 0);
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });
  const targetKey = () => transposeKey(originalKey(), options().pitch_semitones);
  // Keep number inputs uncontrolled so intermediate "-" and decimal input
  // are not overwritten while their valueAsNumber is temporarily NaN.
  let pitchInput!: HTMLInputElement;
  let tempoInput!: HTMLInputElement;

  // Direct entry stays fractional (step="any"); buttons move by one semitone
  // or one percentage point without crossing tempo's exclusive zero bound.
  const canAdjust = (key: AudioOptionKey, delta: -1 | 1) => {
    const next = options()[key] + delta;
    return Number.isFinite(next) && next !== options()[key] && (key !== "tempo_percent" || next > 0);
  };
  const adjust = (key: AudioOptionKey, input: HTMLInputElement, delta: -1 | 1) => {
    if (!canAdjust(key, delta)) return;
    const next = options()[key] + delta;
    input.value = String(next);
    setOptions(key, next);
  };

  // The source is always retained. Lyrics are a separate non-audio output.
  const stems = () => ["original", ...expectedStems(options())];

  const outputCount = () => stems().length + Number(options().extract_lyrics) + Number(options().detect_pitch) +
    (options().extract_pitched_lyrics ? expectedPitchStems(options()).length : 0);
  const validationError = (): string | null => {
    if (props.target) return audioSettingsError(options());
    if (mode() === "search" && !song()) return "Find and select a song before processing audio.";
    const hasUrl = mode() !== "file" && effectiveUrl().length > 0;
    const hasFile = mode() === "file" && file() !== null;
    if (!hasUrl && !hasFile) {
      return "Provide a URL or choose a file to upload.";
    }
    return audioSettingsError(options());
  };

  const handleSubmit = async (event: Event) => {
    event.preventDefault();
    if (submitting()) return;
    const invalid = validationError();
    if (invalid) {
      setError(invalid);
      return;
    }
    setError(null);
    setSubmitting(true);

    const usingUrl = mode() !== "file";
    const chosenUrl = effectiveUrl();
    const chosenFile = file();
    const target = props.target;
    const chosenTitle = mode() === "url" ? sourceTitle() : null;
    const selectionToken = props.selectionToken?.();
    // Snapshot including mixes: editing or removing a mix while the POST is
    // pending must never mutate the submitted payload or the optimistic job.
    const submittedOptions: SeparationOptions = {
      ...options(),
      mixes: options().mixes.map((mix) => ({ ...mix, components: [...mix.components] })),
    };
    try {
      const result = await submitJob({
        url: !target && usingUrl ? chosenUrl : undefined,
        file: !target && !usingUrl ? chosenFile ?? undefined : undefined,
        options: submittedOptions,
      }, target?.id);
      props.onSubmitted(result.work_id === null ? null : {
        id: result.work_id,
        song_id: result.song_id,
        status: result.status,
        position: result.position,
        progress: result.progress,
        source_type: (target?.source_type === "upload" ? "upload" : target?.source_type === "url" ? "url" : usingUrl ? "url" : "upload"),
        source_value: target?.source_value ?? (usingUrl ? chosenUrl : chosenFile!.name),
        title: target?.title ?? (usingUrl ? chosenTitle : chosenFile!.name),
        original_key: null,
        output_key: null,
        result_revision: null,
        options: submittedOptions,
        manifest: null,
        transcript: null,
        pitch: null,
        lyric_pitch_lines: null,
        error_message: null,
        created_at: Math.floor(Date.now() / 1000),
        has_original: false,
        has_pitch_vocals: false,
      }, result.song_id, selectionToken, target?.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Submission failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form class="audio-workspace" data-active-tab={tab()} onSubmit={handleSubmit}>
      <section class="source-panel" aria-label="Audio source">
        <Show when={props.target}>{target => <p>Adding outputs to {target().title ?? target().source_value}. <Button type="button" variant="ghost" onClick={() => props.onClearTarget?.()}>Choose another source</Button></p>}</Show>
        <fieldset disabled={Boolean(props.target)} hidden={Boolean(props.target)} style={{ border: "0", padding: "0", margin: "0", "min-width": "0" }}>
        <div class="source-line">
          <div class="source-tabs" role="group" aria-label="Source type">
            <For each={["url", "file", "search"] as SourceMode[]}>
              {(value) => (
                <Button type="button" variant="ghost" aria-pressed={mode() === value}
                  onClick={() => changeMode(value)}>
                  {value === "url" ? "From URL" : value === "file" ? "Upload audio" : "Find song"}
                </Button>
              )}
            </For>
          </div>
          <Show when={mode() === "file"}>
            <div class="source-field">
              <Label for="file-input">Audio file</Label>
              {/* Providers can omit an audio MIME type; extensions keep those files selectable. */}
              <input id="file-input" type="file" accept="audio/*,.mp3,.wav,.flac,.m4a,.ogg,.aac,.opus,.webm"
                onChange={(e) => { props.onClearTarget?.(); setFile(e.currentTarget.files?.[0] ?? null); setError(null); }} />
              <Show when={file()}>{(f) => <p class="workspace-helper">Selected: {f().name}</p>}</Show>
            </div>
          </Show>
          <Show when={mode() === "url"}>
            <TextField value={url()} onChange={value => { props.onClearTarget?.(); setUrl(value); }} class="source-field">
              <Label for="url-input">Track URL</Label>
              <TextFieldInput id="url-input" type="url" placeholder="https://..." autocomplete="off" />
              <Show when={sourceTitle()}>{title => <p role="status" aria-live="polite" class="workspace-helper">Title: {title()}</p>}</Show>
            </TextField>
          </Show>
          <Show when={mode() === "search"}>
            <div class="song-search source-field">
              <div class="song-search-controls">
                <TextField value={query()} onChange={editQuery} class="source-field">
                  <Label for="song-query">Describe a song</Label>
                  <TextFieldInput id="song-query" type="text" placeholder="Song, artist, or a description…" maxlength={500}
                    autocomplete="off" onKeyDown={event => {
                      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
                      event.preventDefault();
                      if (!event.repeat) void findSong();
                    }} />
                </TextField>
                <VoiceQuery resetToken={voiceRevision()} onStart={invalidateSearch} onTranscript={editQuery} />
                <Button type="button" class="song-search-button" disabled={searching()} onClick={() => { void findSong(); }}>Search</Button>
              </div>
              <Show when={searching()}>
                <p role="status" class="analysis-status">
                  <span aria-hidden="true" class="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" />
                  Finding on YouTube Music…
                </p>
              </Show>
              <Show when={searchError()}><p role="alert" class="song-search-error text-destructive">{searchError()}</p></Show>
              <Show when={songs().length > 0}>
                <SongResults songs={songs()} selectedIndex={selectedSongIndex()} onSelect={setSelectedSongIndex}
                  onClear={invalidateSearch} />
              </Show>
            </div>
          </Show>
        </div>
        </fieldset>
        <Show when={analyzing()}>
          <p role="status" aria-live="polite" class="analysis-status">
            <span aria-hidden="true" class="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
            {mode() !== "file" ? "Downloading audio and analyzing original key…" : "Analyzing original key…"}
          </p>
        </Show>
        <Show when={analysisError()}>
          <p role="alert" class="text-sm text-destructive">Key analysis: {analysisError()}</p>
        </Show>
      </section>

      <nav class="workspace-tabs" role="tablist" aria-label="Workspace">
        <For each={WORKSPACE_TABS}>{(name, index) => (
          <button type="button" role="tab" id={`tab-${name}`} aria-controls={`page-${name}`}
            aria-selected={tab() === name} tabIndex={tab() === name ? 0 : -1}
            onClick={() => showTab(name)}
            onKeyDown={(event) => {
              let next: WorkspaceTab | undefined;
              if (event.key === "ArrowRight") next = WORKSPACE_TABS[(index() + 1) % 3];
              if (event.key === "ArrowLeft") next = WORKSPACE_TABS[(index() + 2) % 3];
              if (event.key === "Home") next = "outputs";
              if (event.key === "End") next = "review";
              if (next) { event.preventDefault(); showTab(next, true); }
            }}>
            {name[0].toUpperCase() + name.slice(1)}
          </button>
        )}</For>
      </nav>

      <div class="workspace-panes">
        <section class="selection-pane workspace-page" id="page-outputs" data-page="outputs"
          role={mobile() ? "tabpanel" : "region"} aria-label={mobile() ? undefined : "Choose your outputs"}
          aria-labelledby={mobile() ? "tab-outputs" : undefined}>
          <div class="workspace-heading"><h2>Choose your outputs</h2><span>All optional</span></div>
          <div class="option-groups">
            <For each={OPTION_GROUPS}>{(group) => (
              <Show when={group !== "Mixes"} fallback={<MixBuilder mixes={options().mixes} onMixesChange={(mixes) => setOptions("mixes", mixes)} mobile={mobile()} />}>
                <fieldset class="option-group" classList={{ "output-group": group === "Outputs" }}>
                  <legend>{group}</legend>
                  <For each={PROCESSING_OPTIONS.filter((option) => option.group === group)}>{(opt) => {
                    const [hovered, setHovered] = createSignal(false);
                    const [focused, setFocused] = createSignal(false);
                    const [expanded, setExpanded] = createSignal(false);
                    const [helpAbove, setHelpAbove] = createSignal(false);
                    const reason = () => lockedOptions()[opt.key];
                    const helpVisible = () => hovered() || focused() || expanded();
                    let helpElement: HTMLParagraphElement | undefined;
                    let optionRow: HTMLDivElement | undefined;
                    createEffect(() => {
                      if (mobile() && reason() && helpVisible() && (focused() || expanded())
                        && helpElement?.isConnected && !helpElement.hidden) {
                        helpElement.scrollIntoView({ block: "nearest", behavior: "instant" });
                      }
                    });
                    createEffect(() => {
                      if (mobile() || !reason() || !helpVisible()) {
                        setHelpAbove(false);
                        return;
                      }
                      const placeHelp = () => {
                        if (!optionRow || !helpElement || helpElement.hidden) return;
                        const row = optionRow.getBoundingClientRect();
                        const height = helpElement.getBoundingClientRect().height;
                        const footer = document.querySelector(".workspace-action");
                        const footerBox = footer?.getBoundingClientRect();
                        const position = footer && getComputedStyle(footer).position;
                        const bottom = footerBox && (position === "fixed" || position === "sticky")
                          && footerBox.top < window.innerHeight ? footerBox.top : window.innerHeight;
                        setHelpAbove(row.bottom + height > bottom && row.top >= height);
                      };
                      placeHelp();
                      window.addEventListener("resize", placeHelp);
                      window.addEventListener("scroll", placeHelp, true);
                      onCleanup(() => {
                        window.removeEventListener("resize", placeHelp);
                        window.removeEventListener("scroll", placeHelp, true);
                      });
                    });
                    return (
                      <div ref={optionRow} class="workspace-option-row" onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
                        <label class="workspace-option" for={`option-${opt.key}`}>
                          <input id={`option-${opt.key}`} type="checkbox" checked={options()[opt.key]} aria-label={opt.label}
                            disabled={!!reason()} aria-describedby={reason() ? `option-help-${opt.key}` : undefined}
                            onChange={(event) => { if (!reason()) setOptions(opt.key, event.currentTarget.checked); }} />
                          <Show when={opt.key === "detect_pitch"}>
                            <svg class="option-microphone" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                              <rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8" />
                            </svg>
                          </Show>
                          <span>{mobile() && opt.mobileLabel ? opt.mobileLabel : opt.label}</span>
                        </label>
                        <Show when={reason()}>
                          <button type="button" class="option-dependency-toggle" aria-label={`Why ${opt.label} is included`}
                            aria-expanded={helpVisible()} aria-controls={`option-help-${opt.key}`} aria-describedby={`option-help-${opt.key}`}
                            onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setExpanded(false); }}
                            onClick={() => setExpanded(value => !value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") { setFocused(false); setExpanded(false); setHovered(false); }
                            }}>Why?</button>
                          <p ref={helpElement} id={`option-help-${opt.key}`} class="option-dependency-help" role="tooltip" hidden={!helpVisible()}
                            style={helpAbove() ? { top: "auto", bottom: "100%" } : undefined}>
                            {reason()} Turn off Karaoke with pitches to change this option.
                          </p>
                        </Show>
                      </div>
                    );
                  }}</For>
                </fieldset>
              </Show>
            )}</For>
          </div>
          <p class="workspace-helper"><strong>Needed stems are extracted automatically.</strong> Only your selected mixes and outputs are downloaded, plus the unchanged original.</p>
          <Show when={options().detect_pitch}>
            <p class="workspace-helper">Karaoke includes vocals, lyrics, lyrics with pitches, instruments and drum and bass separation, with Drums, Bass, Drums + Vocals and Bass + Vocals backing choices. Drums, bass and other instruments are separate downloads. Vocal splits, cleanup and mixes remain optional.</p>
          </Show>
          <Show when={options().extract_pitched_lyrics}>
            <p class="workspace-helper">Pitch-over-word lyrics for each selected vocal stem, or full vocals internally if none selected, are available as TXT and ODT. This text option does not add audio exports.</p>
          </Show>
        </section>
        <aside class="adjustment-rail" aria-label="Adjustments and output preview">
          <section class="workspace-page adjust-page" id="page-adjust" data-page="adjust"
            role={mobile() ? "tabpanel" : "region"} aria-label={mobile() ? undefined : "Fine-tune audio"}
            aria-labelledby={mobile() ? "tab-adjust" : undefined}>
            <h2>Fine-tune &amp; review</h2>
            <div class="workspace-numbers">
              <div>
                <Label for="pitch-input">Pitch shift (semitones)</Label>
                <div class="number-stepper">
                  <Button type="button" variant="outline" size="icon" aria-label="Decrease pitch" aria-controls="pitch-input"
                    disabled={!canAdjust("pitch_semitones", -1)} onClick={() => adjust("pitch_semitones", pitchInput, -1)}>−</Button>
                  <div class="pitch-key-field">
                    <input id="pitch-input" type="number" step="any" ref={pitchInput}
                      aria-describedby={targetKey() ? "pitch-target-key" : undefined}
                      value={DEFAULT_OPTIONS.pitch_semitones}
                      onInput={(event) => setOptions("pitch_semitones", event.currentTarget.valueAsNumber)} />
                    <Show when={targetKey()}>
                      {(key) => <span id="pitch-target-key" class="pitch-key-badge"><span class="sr-only">Resulting key: </span>{key()}</span>}
                    </Show>
                  </div>
                  <Button type="button" variant="outline" size="icon" aria-label="Increase pitch" aria-controls="pitch-input"
                    disabled={!canAdjust("pitch_semitones", 1)} onClick={() => adjust("pitch_semitones", pitchInput, 1)}>+</Button>
                </div>
              </div>
              <div>
                <Label for="tempo-input">Tempo (% of original)</Label>
                <div class="number-stepper">
                  <Button type="button" variant="outline" size="icon" aria-label="Decrease tempo" aria-controls="tempo-input"
                    disabled={!canAdjust("tempo_percent", -1)} onClick={() => adjust("tempo_percent", tempoInput, -1)}>−</Button>
                  <input id="tempo-input" type="number" step="any" ref={tempoInput}
                    value={DEFAULT_OPTIONS.tempo_percent}
                    onInput={(event) => setOptions("tempo_percent", event.currentTarget.valueAsNumber)} />
                  <Button type="button" variant="outline" size="icon" aria-label="Increase tempo" aria-controls="tempo-input"
                    disabled={!canAdjust("tempo_percent", 1)} onClick={() => adjust("tempo_percent", tempoInput, 1)}>+</Button>
                </div>
              </div>
            </div>
            <p class="workspace-helper">Pitch and tempo apply to every generated output, never the original. Changing pitch always includes the full song.</p>
            <div class="workspace-keys" aria-live="polite">
              <div>
                <p class="key-label">Original key</p>
                <Show when={originalKey()} fallback={
                  <p>{analyzed() ? "Original key: Undetermined" : "Awaiting audio"}</p>
                }>
                  <p>Original key: {originalKey()}</p>
                  <KeyNotes musicalKey={originalKey()} />
                </Show>
              </div>
              <div>
                <p class="key-label">Target key</p>
                <Show when={originalKey()} fallback={<p>Awaiting original key</p>}>
                  <p>Target key: {targetKey() ?? "Enter a valid pitch"}</p>
                  <KeyNotes musicalKey={targetKey()} />
                </Show>
              </div>
            </div>
          </section>

          <section class="workspace-page review-page" id="page-review" data-page="review"
            role={mobile() ? "tabpanel" : "region"} aria-label={mobile() ? undefined : "Output preview"}
            aria-labelledby={mobile() ? "tab-review" : undefined}>
            <h2>Output preview</h2>
            <p class="workspace-helper">Tracks and files you'll get ({outputCount()})</p>
            <Show when={options().mixes.length > 0}>
              <p class="preview-count" aria-live="polite">
                {options().mixes.length} {options().mixes.length === 1 ? "mix" : "mixes"} ·
                {" "}{outputCount() - options().mixes.length - 1} separate {outputCount() - options().mixes.length - 1 === 1 ? "output" : "outputs"} · original
              </p>
            </Show>
            <div class="output-tags">
              <For each={stems()}>{(label) => <span>{displayOutputLabel(label, options())}</span>}</For>
              <Show when={options().extract_lyrics}><span>Lyrics (timestamped TXT)</span></Show>
              <Show when={options().detect_pitch}><span>Karaoke with pitches + JSON</span></Show>
              <For each={options().extract_pitched_lyrics ? expectedPitchStems(options()) : []}>
                {label => <span>Lyrics with pitches: {label} (TXT/ODT)</span>}
              </For>
            </div>
            <p class="workspace-helper">Your original is included, unchanged.</p>
          </section>

          <div class="workspace-action">
            <div class="action-summary">
              <span>
                {options().mixes.length > 0
                  ? `${options().mixes.length} ${options().mixes.length === 1 ? "mix" : "mixes"} · original included`
                  : outputCount() === 1 ? "Original only · unchanged" : `${outputCount()} outputs · original included`}
              </span>
              <button type="button" onClick={() => showTab("review", true)}>Review →</button>
            </div>
            <Show when={error()}><p role="alert" class="text-sm text-destructive">{error()}</p></Show>
            <Button type="submit" disabled={submitting()} class="workspace-submit">
              {submitting() ? "Submitting..." : outputCount() > 1 ? "Process audio" : "Download song"}
            </Button>
          </div>
        </aside>
      </div>
    </form>
  );
};

export default SubmitForm;
