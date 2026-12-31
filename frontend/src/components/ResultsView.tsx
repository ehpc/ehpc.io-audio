import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component } from "solid-js";
import type { JobDTO, SongDetail, SongOutputRef, SongVariant } from "~/api";
import { getJob, getOriginalKaraoke, originalUrl, playbackUrl, resultUrl } from "~/api";
import { Button } from "~/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/card";
import AudioMetadata from "~/components/AudioMetadata";
import KeyNotes from "~/components/KeyNotes";
import OutputIcon from "~/components/OutputIcon";
import TranscriptView from "~/components/TranscriptView";
import PitchView from "~/components/PitchView";
import PitchedLyricsView from "~/components/PitchedLyricsView";

export type HistoryScrollRequest = { jobId: number; token: number };

type Choice = { variant: SongVariant; output: SongOutputRef };
type KaraokeVariant = SongVariant & { originalReference?: boolean };
type WorkRequest = [id: number | null | undefined, revision: string | null | undefined, original?: boolean];
const variantKey = (variant: SongVariant) => `${variant.pitch_semitones}:${variant.tempo_percent}`;
const variantLabel = (variant: SongVariant) => `Pitch ${variant.pitch_semitones >= 0 ? "+" : ""}${variant.pitch_semitones} · Tempo ${variant.tempo_percent}%`;
const durationLabel = (seconds: number) => {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const StemCard: Component<{ identity: string; choices: Choice[]; originalKey?: string | null; primary: boolean }> = props => {
  const [selected, setSelected] = createSignal(variantKey(props.choices[0].variant));
  const choice = () => props.choices.find(item => variantKey(item.variant) === selected()) ?? props.choices[0];
  const url = () => resultUrl(choice().output.work_id, choice().output.label, choice().output.revision);
  return <Card>
    <CardHeader>
      <CardTitle class="flex items-center justify-between gap-4 text-base">
        <span class="flex items-center gap-2"><OutputIcon label={choice().output.display_name} identity={props.identity} />{choice().output.display_name}</span>
        <span class="text-xs font-normal text-muted-foreground">{durationLabel(choice().output.manifest.duration_s)} · {(choice().output.manifest.size_bytes / 1048576).toFixed(1)} MB</span>
      </CardTitle>
      <Show when={props.choices.length > 1} fallback={<p class="text-xs text-muted-foreground">{variantLabel(choice().variant)}</p>}>
        <label>Version <select aria-label={`${choice().output.display_name} version`} value={variantKey(choice().variant)} onChange={event => setSelected(event.currentTarget.value)}>
          <For each={props.choices}>{item => <option value={variantKey(item.variant)}>{variantLabel(item.variant)}</option>}</For>
        </select></label>
      </Show>
      <Show when={props.originalKey}>{key => <p class="text-sm text-muted-foreground">Source key: {key()}</p>}</Show>
    </CardHeader>
    <CardContent class="space-y-3">
      <audio controls preload={props.primary ? "auto" : "none"} class="w-full" src={playbackUrl(url())} />
      <a href={url()} download={choice().output.manifest.download_name} class="inline-block text-sm font-medium text-primary underline-offset-4 hover:underline">Download {choice().output.manifest.download_name}</a>
    </CardContent>
  </Card>;
};

type ResultsViewProps = { detail: SongDetail; onReset: () => void; scrollRequest?: HistoryScrollRequest | null; refreshToken: number; onStaleDetail: (songId: number) => void; onVerificationNeeded?: (job: JobDTO) => void; onAnalyzeBeats?: (job: JobDTO) => Promise<void> };
const ResultsPanel: Component<ResultsViewProps> = props => {
  const [karaokeKey, setKaraokeKey] = createSignal("");
  const [pitchedKey, setPitchedKey] = createSignal("");
  const [works, setWorks] = createSignal<Record<string, JobDTO>>({});
  const [lyricSeek, setLyricSeek] = createSignal<{ token: number; seconds: number; target: string }>();
  let seekToken = 0;
  const [analyzingBeats, setAnalyzingBeats] = createSignal(false);
  const [beatError, setBeatError] = createSignal("");
  const requestedBeats = new Set<string>();
  const analyzeSelectedBeats = async (job: JobDTO) => {
    if (!props.onAnalyzeBeats || analyzingBeats()) return;
    setAnalyzingBeats(true);
    setBeatError("");
    try { await props.onAnalyzeBeats(job); }
    catch (error) { setBeatError(error instanceof Error ? error.message : "Could not analyze beats."); }
    finally { setAnalyzingBeats(false); }
  };
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const pending = new Map<string, number>();
  const verificationNotified = new Set<string>();
  let loadEpoch = 0;
  let refreshToken = props.refreshToken;
  let container!: HTMLDivElement;
  let consumedScrollToken: number | null = null;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    container.querySelectorAll<HTMLAudioElement>("#song-audio audio").forEach(audio => {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    });
  });
  const karaokeVariants = createMemo<KaraokeVariant[]>(() => {
    const variants = props.detail.variants.filter(variant => variant.karaoke_work_id !== null);
    if (!variants.length || props.detail.summary.original_work_id === null ||
        variants.some(variant => variant.pitch_semitones === 0 && variant.tempo_percent === 100)) return variants;
    return [...variants, {
      ...variants[0], pitch_semitones: 0, tempo_percent: 100, outputs: [], originalReference: true,
    }];
  });
  const karaoke = () => karaokeVariants().find(v => variantKey(v) === karaokeKey()) ?? karaokeVariants()[0];
  const pitchedVariants = () => props.detail.variants.filter(v => v.pitched_lyrics_work_id !== null);
  const pitched = () => pitchedVariants().find(v => variantKey(v) === pitchedKey()) ?? pitchedVariants()[0];
  const lyrics = () => props.detail.variants.reduce<SongVariant | undefined>((latest, variant) =>
    variant.lyrics_work_id !== null && (latest?.lyrics_work_id == null || variant.lyrics_work_id > latest.lyrics_work_id) ? variant : latest, undefined);
  const cacheKey = (id: number | null | undefined, revision: string | null | undefined, original = false) => id == null ? "" :
    JSON.stringify(original ? [id, revision, "original"] : revision === undefined ? [id] : [id, revision]);
  const work = (id: number | null | undefined, revision: string | null | undefined, original = false) => works()[cacheKey(id, revision, original)];
  const requestedRefs = (): WorkRequest[] => {
    const k = karaoke(), p = pitched(), l = lyrics();
    return [
      [k?.karaoke_work_id, k?.karaoke_revision, k?.originalReference], [p?.pitched_lyrics_work_id, p?.pitched_lyrics_revision],
      [l?.lyrics_work_id, l?.lyrics_revision], [k ? null : props.detail.summary.original_work_id, undefined],
    ];
  };
  createEffect(() => {
    const token = props.refreshToken;
    if (token !== refreshToken) {
      refreshToken = token;
      loadEpoch++;
      setErrors({});
    }
  });
  createEffect(() => {
    const refs = requestedRefs();
    const epoch = loadEpoch;
    for (const [id, revision, original] of refs) {
      const key = cacheKey(id, revision, original);
      if (id == null || works()[key] || errors()[key] || pending.get(key) === epoch) continue;
      pending.set(key, epoch);
      const songId = props.detail.summary.id;
      void (original ? getOriginalKaraoke(id) : getJob(id)).then(job => {
        if (disposed || epoch !== loadEpoch) return;
        if (revision !== undefined && (job.result_revision ?? null) !== revision) {
          if (!requestedRefs().some(([currentId, currentRevision, currentOriginal]) => cacheKey(currentId, currentRevision, currentOriginal) === key)) return;
          setErrors(existing => ({ ...existing, [key]: "The saved output changed. Refresh this song to load its current version." }));
          props.onStaleDetail(songId);
          return;
        }
        setWorks(existing => ({ ...existing, [key]: job }));
      }).catch(error => {
        if (!disposed && epoch === loadEpoch) setErrors(existing => ({ ...existing, [key]: error instanceof Error ? error.message : "Could not load output." }));
      }).finally(() => {
        if (pending.get(key) === epoch) pending.delete(key);
      });
    }
  });
  createEffect(() => {
    const notify = props.onVerificationNeeded;
    if (!notify) return;
    const songId = props.detail.summary.id;
    for (const [id, revision, original] of requestedRefs()) {
      const job = work(id, revision, original);
      if (!job?.lyrics_need_verification || (job.song_id != null && job.song_id !== songId)) continue;
      const key = JSON.stringify([songId, id, revision, original, job.result_revision]);
      if (verificationNotified.has(key)) continue;
      verificationNotified.add(key);
      notify(job);
    }
  });
  const karaokeJob = () => {
    const variant = karaoke();
    return variant ? work(variant.karaoke_work_id, variant.karaoke_revision, variant.originalReference) : undefined;
  };
  createEffect(() => {
    const job = karaokeJob();
    if (!job?.pitch || job.status !== "done" || job.pitch.beat_grid != null ||
      !props.onAnalyzeBeats || props.detail.summary.active_work_ids.length || analyzingBeats()) return;
    const key = targetIdentity(karaoke()!);
    if (requestedBeats.has(key)) return;
    requestedBeats.add(key);
    void analyzeSelectedBeats(job);
  });
  const targetIdentity = (variant: KaraokeVariant) => JSON.stringify([props.detail.summary.id, variantKey(variant), variant.karaoke_work_id, variant.karaoke_revision, Boolean(variant.originalReference)]);
  const navigateToKaraoke = (variant: KaraokeVariant, seconds: number) => {
    setKaraokeKey(variantKey(variant));
    setLyricSeek({ token: ++seekToken, seconds, target: targetIdentity(variant) });
    const section = container.querySelector<HTMLElement>("#song-karaoke");
    section?.scrollIntoView({ behavior: "smooth", block: "start" });
    section?.focus({ preventScroll: true });
  };
  const pitchedKaraoke = () => karaokeVariants().find(variant => !variant.originalReference && variantKey(variant) === (pitched() && variantKey(pitched()!)));
  const transcriptKaraoke = () => karaoke();
  createEffect(() => {
    const request = lyricSeek();
    const current = karaoke();
    if (request && (!current || request.target !== targetIdentity(current))) setLyricSeek(undefined);
  });
  const sourceKey = () => props.detail.summary.original_key ?? karaokeJob()?.original_key ??
    work(props.detail.summary.original_work_id, undefined)?.original_key ??
    work(lyrics()?.lyrics_work_id, lyrics()?.lyrics_revision)?.original_key ??
    work(pitched()?.pitched_lyrics_work_id, pitched()?.pitched_lyrics_revision)?.original_key ?? null;
  const grouped = createMemo(() => {
    const groups = new Map<string, Choice[]>();
    for (const variant of props.detail.variants) for (const output of variant.outputs) {
      const choices = groups.get(output.identity) ?? [];
      choices.push({ variant, output });
      groups.set(output.identity, choices);
    }
    return groups;
  });
  const identities = createMemo(() => Array.from(grouped().keys()));
  createEffect(() => {
    const request = props.scrollRequest;
    if (!request || request.jobId !== props.detail.summary.id || request.token === consumedScrollToken) return;
    const variant = karaoke();
    if (variant && !karaokeJob() && !errors()[cacheKey(variant.karaoke_work_id, variant.karaoke_revision, variant.originalReference)]) return;
    consumedScrollToken = request.token;
    queueMicrotask(() => {
      if (!container.isConnected || props.scrollRequest?.token !== request.token) return;
      (container.querySelector<HTMLElement>("#song-karaoke") ?? container).scrollIntoView({ behavior: "instant", block: "start" });
    });
  });
  return <div ref={container} class="results-panel space-y-6 pb-4">
    <Show when={karaokeJob()}>{job => <AudioMetadata job={job()} />}</Show>
    <Show when={!karaokeJob() && (sourceKey() || work(props.detail.summary.original_work_id, undefined))}>
      <p class="text-xs text-muted-foreground">Original key: {sourceKey() ?? "Undetermined"}<KeyNotes musicalKey={sourceKey()} /></p>
    </Show>
    <Show when={karaokeVariants().length > 0}>
      <section id="song-karaoke" tabIndex={-1}>
        <Card><CardContent class="min-w-0 space-y-3 p-4">
          <h3 class="inline-flex items-center gap-2 text-base font-semibold"><OutputIcon label="Karaoke with pitches" identity="karaoke" /> Karaoke with pitches</h3>
          <Show when={karaokeVariants().length > 1}><label class="block">Karaoke version <select aria-label="Karaoke version" value={variantKey(karaoke()!)} onChange={event => { setLyricSeek(undefined); setKaraokeKey(event.currentTarget.value); }}><For each={karaokeVariants()}>{variant => <option value={variantKey(variant)}>{variant.originalReference ? "Original · " : ""}{variantLabel(variant)}</option>}</For></select></label></Show>
          <Show when={karaoke()?.originalReference}><p class="text-xs text-muted-foreground">Original recording at its original pitch and tempo. Isolated backing tracks are available in generated versions.</p></Show>
          <Show when={karaokeJob()} fallback={<Show when={!errors()[cacheKey(karaoke()?.karaoke_work_id, karaoke()?.karaoke_revision, karaoke()?.originalReference)]}><p role="status">Loading karaoke…</p></Show>}>{job => <>
            <Show when={analyzingBeats()}><p role="status">Preparing karaoke beats automatically…</p></Show>
            <Show when={beatError()}><p role="alert">Automatic beat analysis failed: {beatError()}</p></Show>
            <PitchView job={job()} outputs={karaoke()?.outputs ?? []} originalWorkId={props.detail.summary.original_work_id} originalReference={karaoke()?.originalReference} lyricSeek={karaoke() && lyricSeek()?.target === targetIdentity(karaoke()!) ? lyricSeek() : undefined} />
          </>}</Show>
        </CardContent></Card>
      </section>
    </Show>
    <Show when={pitchedVariants().length > 0}>
      <section id="song-pitched-lyrics" tabIndex={-1}>
        <Card><CardContent class="min-w-0 space-y-3 p-4">
          <h3 class="flex items-center gap-2 text-base font-semibold"><OutputIcon kind="pitched-lyrics" label="Lyrics with pitches" />Lyrics with pitches</h3>
          <Show when={pitchedVariants().length > 1}><label class="block">Lyrics with pitches version <select aria-label="Pitched lyrics version" value={variantKey(pitched()!)} onChange={event => setPitchedKey(event.currentTarget.value)}><For each={pitchedVariants()}>{variant => <option value={variantKey(variant)}>{variantLabel(variant)}</option>}</For></select></label></Show>
          <Show when={work(pitched()?.pitched_lyrics_work_id, pitched()?.pitched_lyrics_revision)} fallback={<Show when={!errors()[cacheKey(pitched()?.pitched_lyrics_work_id, pitched()?.pitched_lyrics_revision)]}><p role="status">Loading lyrics with pitches…</p></Show>}>{job => <PitchedLyricsView job={job()} onSeek={pitchedKaraoke() ? seconds => navigateToKaraoke(pitchedKaraoke()!, seconds) : undefined} />}</Show>
        </CardContent></Card>
      </section>
    </Show>
    <Show when={lyrics()}>{variant => <section id="song-lyrics" tabIndex={-1}><Show when={work(variant().lyrics_work_id, variant().lyrics_revision)} fallback={<Show when={!errors()[cacheKey(variant().lyrics_work_id, variant().lyrics_revision)]}><p role="status">Loading lyrics…</p></Show>}>{job => <Card><CardContent class="p-4"><TranscriptView job={job()} onSeek={transcriptKaraoke() ? seconds => { const target = transcriptKaraoke()!; navigateToKaraoke(target, seconds * 100 / target.tempo_percent); } : undefined} /></CardContent></Card>}</Show></section>}</Show>
    <Show when={props.detail.summary.has_original || grouped().size > 0}><section id="song-audio" tabIndex={-1} class="space-y-4">
      <Show when={props.detail.summary.has_original && props.detail.summary.original_work_id !== null}><Card><CardHeader><CardTitle class="flex items-center gap-2 text-base"><OutputIcon label="Original" identity="original" />Original</CardTitle></CardHeader><CardContent class="space-y-3"><audio controls preload={karaokeVariants().length ? "none" : "auto"} class="w-full" src={playbackUrl(originalUrl(props.detail.summary.original_work_id!))} /><a href={originalUrl(props.detail.summary.original_work_id!)} download="" class="inline-block text-sm font-medium text-primary underline-offset-4 hover:underline">Download original</a></CardContent></Card></Show>
      <For each={identities()}>{identity => <StemCard identity={identity} choices={grouped().get(identity)!} originalKey={sourceKey()}
        primary={!karaokeVariants().length && !(props.detail.summary.has_original && props.detail.summary.original_work_id !== null)
          && identity === (grouped().has("song") ? "song" : identities()[0])} />}</For>
    </section></Show>
    <For each={requestedRefs().map(([id, revision, original]) => errors()[cacheKey(id, revision, original)]).filter((message): message is string => Boolean(message)).filter((message, index, all) => all.indexOf(message) === index)}>{message => <p role="alert">Could not load output: {message}</p>}</For>
    <Button variant="outline" onClick={props.onReset}>Start another job</Button>
  </div>;
};

const ResultsView: Component<ResultsViewProps> = props => (
  <For each={[props.detail.summary.id]}>{() => <ResultsPanel detail={props.detail} onReset={props.onReset}
    scrollRequest={props.scrollRequest} refreshToken={props.refreshToken} onStaleDetail={props.onStaleDetail} onVerificationNeeded={props.onVerificationNeeded} onAnalyzeBeats={props.onAnalyzeBeats} />}</For>
);

export default ResultsView;
