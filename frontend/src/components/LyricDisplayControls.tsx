import { For, Show, type Component } from "solid-js";
import type { LyricViewMode } from "~/api";
import { ROMANIZATION_LABELS, type LyricDisplayController } from "~/lib/lyricDisplay";
import LyricVerificationNotice from "~/components/LyricVerificationNotice";

const LyricDisplayControls: Component<{ display: LyricDisplayController }> = props => {
  const active = (): LyricViewMode[] => [
    ...(props.display.mode() === "original" ? [] : [props.display.mode() as LyricViewMode]),
    ...(props.display.english() ? ["english" as const] : []),
  ];
  const label = (mode: LyricViewMode) => mode === "english" ? "English" : ROMANIZATION_LABELS[mode];
  return <><LyricVerificationNotice job={props.display.job()} /><Show when={props.display.modes().length || props.display.allowsEnglish()}>
    <div class="lyric-display-controls" aria-label="Lyric display language">
      <div class="lyric-display-buttons" role="group" aria-label="Lyric display modes">
        <button type="button" aria-pressed={props.display.mode() === "original"} onClick={() => props.display.selectMode("original")}>Original</button>
        <For each={props.display.modes()}>{mode => <button type="button" aria-pressed={props.display.mode() === mode} onClick={() => props.display.selectMode(mode)}>{ROMANIZATION_LABELS[mode]}</button>}</For>
        <Show when={props.display.allowsEnglish()}><button type="button" aria-pressed={props.display.english()} onClick={() => props.display.toggleEnglish()}>English</button></Show>
      </div>
      <For each={active()}>{mode => <>
        <Show when={props.display.states()[mode]?.loading}><span role="status">Preparing {label(mode)}…</span></Show>
        <Show when={props.display.states()[mode]?.error}>{error => <span role="alert">{error()} <button type="button" onClick={() => props.display.retry(mode)}>Retry {label(mode)}</button></span>}</Show>
      </>}</For>
      <Show when={active().length}><small>AI display via {props.display.model() ? `${props.display.model()} / ` : ""}OpenRouter. Pronunciation and translation may be imperfect. Audio, timing and original downloads are unchanged.</small></Show>
    </div>
  </Show></>;
};
export default LyricDisplayControls;
