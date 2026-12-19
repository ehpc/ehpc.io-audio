import { createMemo, createSignal, For, Show, type Component } from "solid-js";
import type { JobDTO } from "~/api";
import { pitchedLyricsDownloadUrl } from "~/api";
import LearnLyricsDialog from "~/components/LearnLyricsDialog";
import { displayOutputLabel } from "~/lib/expectedStems";
import CopyLyricsButton from "~/components/CopyLyricsButton";
import LyricDisplayControls from "~/components/LyricDisplayControls";
import { LyricDisplayProvider, useLyricDisplay } from "~/lib/lyricDisplay";
import LyricTimestampText from "~/components/LyricTimestampText";

const PitchedLyricsView: Component<{ job: JobDTO; onSeek?: (seconds: number) => void }> = (props) => {
  const display = useLyricDisplay(() => props.job);
  const [label, setLabel] = createSignal(props.job.pitched_lyrics?.[0]?.label ?? "");
  const track = createMemo(() => display.tracks().find(item => item.label === label()) ?? display.tracks()[0]);
  return (
    <LyricDisplayProvider job={props.job} display={display}><section class="pitched-lyrics-view" aria-label="Lyrics with pitches">
      <LyricDisplayControls display={display} />
      <div class="pitch-controls">
        <label>Vocal stem
          <select aria-label="Pitched lyrics vocal stem" value={track()?.label} onChange={event => setLabel(event.currentTarget.value)}>
            <For each={display.tracks()}>{item => <option value={item.label}>{displayOutputLabel(item.label, props.job.options)}</option>}</For>
          </select>
        </label>
        <LearnLyricsDialog job={props.job} />
        <CopyLyricsButton text={[track()?.text ?? "", ...display.englishRows().map(row => `${row.prefix}${display.text(row.source)}\n↳ ${row.text}`)].join("\n")} trackLabel={track()?.label} />
        <a href={pitchedLyricsDownloadUrl(props.job.id, track()?.label ?? "", "txt", props.job.result_revision)} download=""
          class="text-sm font-medium text-primary hover:underline">Download lyrics with pitches TXT</a>
        <a href={pitchedLyricsDownloadUrl(props.job.id, track()?.label ?? "", "odt", props.job.result_revision)} download=""
          class="text-sm font-medium text-primary hover:underline">Download lyrics with pitches ODT</a>
      </div>
      <p class="text-sm text-muted-foreground">Output clock · pitch {props.job.options.pitch_semitones >= 0 ? "+" : ""}{props.job.options.pitch_semitones} semitones · tempo {props.job.options.tempo_percent}%.</p>
      <pre class="pitched-lyrics-text" tabIndex={0} role="region" aria-label="Aligned pitch and lyric text">
        <LyricTimestampText text={track()?.text ?? ""} wideCharacters={track()?.wide_characters} onSeek={props.onSeek} unavailable="Karaoke for this version is unavailable; add karaoke output" />
      </pre>
      <Show when={display.englishRows().length}>
        <section class="lyric-english-lines" aria-label="Line-by-line English">
          <For each={display.englishRows()}>{row => <p><span><LyricTimestampText text={row.prefix} onSeek={props.onSeek} unavailable="Karaoke for this version is unavailable; add karaoke output" />{display.text(row.source)}</span><span lang="en" class="lyric-english-line">{row.text}</span></p>}</For>
        </section>
      </Show>
    </section></LyricDisplayProvider>
  );
};

export default PitchedLyricsView;
