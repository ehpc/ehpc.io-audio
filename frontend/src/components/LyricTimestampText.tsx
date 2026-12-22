import { For, type Component } from "solid-js";

type Part = { text: string; seconds?: number; wide?: boolean };

const LyricTimestampText: Component<{ text: string; wideCharacters?: string; onSeek?: (seconds: number) => void; unavailable?: string }> = props => {
  const parts = () => {
    const result: Part[] = [];
    const wide = new Set(props.wideCharacters ?? []);
    const addText = (text: string) => {
      let plain = "";
      for (const char of text) {
        if (wide.has(char)) {
          if (plain) result.push({ text: plain });
          plain = "";
          result.push({ text: char, wide: true });
        } else plain += char;
      }
      if (plain) result.push({ text: plain });
    };
    const pattern = /^(\[([0-9]+):([0-5][0-9])\])/gm;
    let last = 0;
    for (const match of props.text.matchAll(pattern)) {
      addText(props.text.slice(last, match.index));
      result.push({ text: match[1], seconds: Number(match[2]) * 60 + Number(match[3]) });
      last = match.index! + match[0].length;
    }
    addText(props.text.slice(last));
    return result;
  };
  return <For each={parts()}>{part => part.seconds !== undefined
    ? <button type="button" style={{ "min-height": "0" }} class="text-primary underline underline-offset-2 disabled:cursor-not-allowed disabled:text-muted-foreground" disabled={!props.onSeek} title={props.onSeek ? "Go to karaoke" : props.unavailable ?? "Karaoke is unavailable"} aria-label={`${part.text} — ${props.onSeek ? "go to karaoke" : props.unavailable ?? "karaoke unavailable"}`} onClick={() => props.onSeek?.(part.seconds!)}>{part.text}</button>
    : part.wide ? <span style={{ display: "inline-block", width: "2ch" }}>{part.text}</span> : part.text}</For>;
};
export default LyricTimestampText;
