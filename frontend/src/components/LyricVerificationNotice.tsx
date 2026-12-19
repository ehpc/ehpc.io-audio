import { createMemo, Show, type Component } from "solid-js";
import type { JobDTO } from "~/api";

const LyricVerificationNotice: Component<{ job: JobDTO }> = props => {
  const review = () => props.job.transcript?.reference;
  const message = createMemo(() => {
    const source = review()?.source_verification;
    if (!source) return "Lyrics have not been independently source-checked. Reprocess this song to check other sources; words may be wrong.";
    const expires = review()?.source_verification_expires_at;
    if (expires != null && expires * 1000 <= Date.now()) return "The lyric source check has expired. Reprocess to refresh the evidence; words may be wrong.";
    if (source.status !== "matched") return `Independent lyric source check: ${source.status.replaceAll("_", " ")}. ${source.reason} Words remain unverified.`;
    const lines = review()?.lines ?? [];
    const checked = lines.filter(line => line.verification_status === "corroborated" || line.verification_status === "acoustically_verified").length;
    const changed = lines.filter(line => line.verification_status === "acoustically_verified").length;
    const conflicts = lines.filter(line => line.verification_status === "conflict").length;
    return `${checked}/${lines.length} lines supported by multiple websites; ${changed} corrections acoustically supported; ${conflicts} unresolved conflicts. Other words remain unchecked. Website agreement is not proof of the sung words.`;
  });
  return <Show when={props.job.transcript}>
    <p role="note" aria-label="Lyric source verification" class="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground">{message()}</p>
  </Show>;
};
export default LyricVerificationNotice;
