import { createContext, createEffect, createMemo, createSignal, onCleanup, useContext, type Accessor, type ParentComponent } from "solid-js";
import { prepareLyricView, type JobDTO, type LyricViewMode, type LyricViewResult, type RomanizationMode } from "~/api";

export const ROMANIZATION_LABELS: Record<RomanizationMode, string> = {
  romaji: "Rōmaji", pinyin: "Pinyin", revised: "Revised Romanization",
};
export function displayKey(text: string, context = text): string {
  return JSON.stringify([context, text]);
}
export function romanizationModes(language: string | null, text: string): RomanizationMode[] {
  const lang = language?.toLowerCase().split(/[-_]/)[0] ?? "";
  const japanese = ["ja", "jpn", "japanese"].includes(lang) || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
  const korean = ["ko", "kor", "korean"].includes(lang) || /\p{Script=Hangul}/u.test(text);
  const chinese = ["zh", "zho", "cmn", "chinese"].includes(lang);
  const han = /\p{Script=Han}/u.test(text);
  const result: RomanizationMode[] = [];
  if (japanese || (han && !chinese && !korean)) result.push("romaji");
  if (chinese || (han && !japanese && !korean)) result.push("pinyin");
  if (korean) result.push("revised");
  return result;
}
function identity(job: JobDTO): string {
  return `${job.id}:${job.result_revision ?? "legacy"}:${job.options.pitch_semitones}:${job.options.tempo_percent}`;
}
interface ConversionState {
  loading: boolean;
  result?: LyricViewResult;
  error?: string;
}
type ConversionStates = Partial<Record<LyricViewMode, ConversionState>>;

export function createLyricDisplay(job: Accessor<JobDTO>) {
  const [mode, setMode] = createSignal<RomanizationMode | "original">("original");
  const [english, setEnglish] = createSignal(false);
  const [states, setStates] = createSignal<ConversionStates>({});
  const requests = new Map<LyricViewMode, AbortController>();
  let epoch = 0;
  const reset = () => {
    epoch++;
    for (const request of requests.values()) request.abort();
    requests.clear();
    setStates({}); setMode("original"); setEnglish(false);
  };
  const jobIdentity = createMemo(() => identity(job()));
  createEffect(() => { jobIdentity(); reset(); });
  onCleanup(reset);
  const modes = createMemo(() => romanizationModes(job().transcript?.language ?? null, job().transcript?.timestamped_text ?? ""));
  const allowsEnglish = createMemo(() => {
    const language = job().transcript?.language?.toLowerCase().split(/[-_]/)[0];
    return !["en", "eng", "english"].includes(language ?? "") || /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(job().transcript?.timestamped_text ?? "");
  });
  async function load(target: LyricViewMode) {
    if (states()[target]?.loading || states()[target]?.result) return;
    const current = job();
    const generation = epoch;
    const abort = new AbortController();
    requests.set(target, abort);
    setStates(old => ({ ...old, [target]: { loading: true } }));
    try {
      const result = await prepareLyricView(current.id, current.result_revision, target, abort.signal);
      if (generation === epoch && !abort.signal.aborted) setStates(old => ({ ...old, [target]: { loading: false, result } }));
    } catch (error) {
      if (generation === epoch && !abort.signal.aborted) setStates(old => ({ ...old, [target]: { loading: false, error: error instanceof Error ? error.message : "Lyric conversion failed." } }));
    } finally {
      if (requests.get(target) === abort) requests.delete(target);
    }
  }
  const romanized = () => mode() === "original" ? undefined : states()[mode() as RomanizationMode]?.result;
  const translated = () => english() ? states().english?.result : undefined;
  const text = (source: string, context?: string) => romanized()?.values[displayKey(source, context)] ?? romanized()?.values[displayKey(source)] ?? source;
  const translation = (source: string) => translated()?.values[displayKey(source)] ?? "";
  const transcriptText = () => {
    const rows = (romanized() ?? translated())?.rows;
    if (!rows) return job().transcript?.timestamped_text ?? "";
    const body = rows.flatMap(row => {
      if (row.key === null) return [row.source];
      const original = `${row.prefix}${text(row.source)}`;
      const englishLine = translation(row.source);
      return englishLine ? [original, `${row.prefix}↳ ${englishLine}`] : [original];
    }).join("\n");
    return body + (job().transcript?.timestamped_text.endsWith("\n") ? "\n" : "");
  };
  return {
    job, mode, english, states, modes, allowsEnglish, text, translation, transcriptText,
    tracks: () => romanized()?.pitched_lyrics ?? job().pitched_lyrics ?? [],
    englishRows: () => translated()?.rows.filter(row => row.key !== null) ?? [],
    model: () => romanized()?.model ?? translated()?.model ?? null,
    selectMode(target: RomanizationMode | "original") { setMode(target); if (target !== "original") void load(target); },
    toggleEnglish() { const next = !english(); setEnglish(next); if (next) void load("english"); },
    retry(target: LyricViewMode) { void load(target); },
  };
}
export type LyricDisplayController = ReturnType<typeof createLyricDisplay>;
const LyricDisplayContext = createContext<LyricDisplayController>();
export const LyricDisplayProvider: ParentComponent<{ job: JobDTO; display?: LyricDisplayController }> = props => {
  const display = props.display ?? createLyricDisplay(() => props.job);
  return <LyricDisplayContext.Provider value={display}>{props.children}</LyricDisplayContext.Provider>;
};
export function useLyricDisplay(job: Accessor<JobDTO>): LyricDisplayController {
  const inherited = useContext(LyricDisplayContext);
  return inherited && identity(inherited.job()) === identity(job()) ? inherited : createLyricDisplay(job);
}
