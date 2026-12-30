import { mixIdValid, stemMixError, type StemMix } from "~/lib/stemMix";

export type JobStatus = "queued" | "running" | "done" | "failed";
export type JobPhase = "source" | "analysis" | "wait" | "metadata" | "separation" | "lyrics" | "pitch" | "export";

export interface JobProgress {
  steps: JobPhase[];
  current: JobPhase | null;
}

export interface StemManifestEntry {
  label: string;
  /** Visible name for the output; the mix name for mix ids, absent in historical payloads. */
  display_name?: string;
  filename: string;
  download_name: string;
  size_bytes: number;
  duration_s: number;
}

export interface SongAvailability {
  audio: boolean;
  karaoke: boolean;
  lyrics: boolean;
  pitched_lyrics: boolean;
}

export interface SongSummary {
  id: number;
  title: string | null;
  source_type: string;
  source_value: string;
  created_at: number;
  open_count: number;
  has_original: boolean;
  original_work_id: number | null;
  original_key: string | null;
  status: JobStatus;
  latest_work_id: number;
  active_work_id: number | null;
  active_work_ids: number[];
  availability: SongAvailability;
}

export interface SongOutputRef {
  identity: string;
  label: string;
  display_name: string;
  work_id: number;
  revision: string | null;
  manifest: StemManifestEntry;
}

export interface SongVariant {
  pitch_semitones: number;
  tempo_percent: number;
  outputs: SongOutputRef[];
  karaoke_work_id: number | null;
  karaoke_revision: string | null;
  lyrics_work_id: number | null;
  lyrics_revision: string | null;
  pitched_lyrics_work_id: number | null;
  pitched_lyrics_revision: string | null;
}

export interface SongDetail {
  summary: SongSummary;
  variants: SongVariant[];
}

export interface SeparationOptions {
  extract_vocals: boolean;
  extract_instruments: boolean;
  extract_lyrics: boolean;
  detect_pitch: boolean;
  extract_pitched_lyrics: boolean;
  mixes: StemMix[];
  decrowd: boolean;
  decrowd_vocals: boolean;
  dereverb: boolean;
  genders: boolean;
  lead_backing: boolean;
  drums: boolean;
  pitch_semitones: number;
  tempo_percent: number;
}
export interface TranscriptSegmentDTO {
  start_s: number;
  end_s: number;
  text: string;
}

export type TranscriptSectionLabel =
  | "intro"
  | "verse"
  | "chorus"
  | "bridge"
  | "inst"
  | "outro"
  | "silence"
  | "pre-chorus";

export interface TranscriptSectionDTO {
  start_s: number;
  end_s: number;
  label: TranscriptSectionLabel;
}

export interface TranscriptDTO {
  status: "recognized" | "empty";
  language: string | null;
  timestamp_reference: "original";
  segments: TranscriptSegmentDTO[];
  sections: TranscriptSectionDTO[];
  structure_model: string | null;
  words?: AlignedWordDTO[];
  reference?: ReferenceReviewDTO | null;
  asr_model?: string | null;
  word_alignment?: string | null;
  recognition_chunks?: RecognitionChunkDTO[];
  untimed?: UntimedRecognitionDTO[];
  asr_extras?: TranscriptSegmentDTO[];
  canonical_word_positions?: CanonicalWordPositionDTO[];
  presentation_lines: LyricLineProjectionDTO[];
  original_timestamped_text?: string | null;
  timestamped_text: string;
}

export interface CanonicalWordPositionDTO {
  word_index: number;
  reference_line_index: number;
  reference_token_index: number;
}

export interface LyricLineProjectionDTO {
  text: string;
  source_kind: "canonical" | "asr-extra" | "asr-word" | "segment" | "untimed";
  source_index: number;
  cue_index?: number;
  canonical_line_index: number | null;
  onset_s: number | null;
  end_s: number | null;
  onset_source: "provider-synced" | "acoustic" | "unknown";
  words: { word_index: number; token_index: number }[];
}

export interface PitchedLyricsTrackDTO {
  label: string;
  text: string;
  /** Unique two-column codepoints from the server's shared Unicode width rules. */
  wide_characters: string;
}

export interface AlignedWordDTO {
  start_s: number;
  end_s: number;
  text: string;
  probability: number | null;
  alignment_score?: number | null;
  origin?: "asr" | "reference-aligned" | "asr-extra";
}

export interface PitchNoteDTO {
  start_s: number;
  end_s: number;
  midi: number;
  frequency_hz: number;
  confidence: number | null;
  note: string;
  cents: number | null;
  word_indices: number[];
}

export interface PitchContourPointDTO {
  time_s: number;
  frequency_hz: number | null;
  confidence: number;
}

export interface PitchTrackDTO {
  label: string;
  notes: PitchNoteDTO[];
  contour?: PitchContourPointDTO[];
  contour_model?: string | null;
}
export interface BeatGridDTO {
  model: string;
  beats: { time_s: number; is_downbeat: boolean; confidence: number | null }[];
}


export interface PitchAnalysisDTO {
  version: number;
  model: string;
  source_duration_s: number;
  duration_s: number;
  pitch_shift_semitones: number;
  tempo_percent: number;
  timestamp_reference: "output";
  pitch_reference: "output";
  word_alignment: string | null;
  tracks: PitchTrackDTO[];
  words: AlignedWordDTO[];
  beat_grid?: BeatGridDTO | null;
}

export interface LyricPitchTrackDTO {
  track_index: number;
  note_indices: number[];
}

export interface LyricPitchWordDTO {
  token_index: number;
  start_s: number;
  end_s: number;
  origin: "measured" | "interpolated";
  tracks: LyricPitchTrackDTO[];
}

export interface LyricPitchLineDTO {
  source_kind: "canonical" | "asr-extra" | "asr-word" | "segment" | "untimed";
  source_index: number;
  cue_index?: number;
  canonical_line_index: number | null;
  start_s: number | null;
  end_s: number | null;
  bounds_source: "provider-synced" | "acoustic" | "unknown";
  words: LyricPitchWordDTO[];
  tracks: LyricPitchTrackDTO[];
}

export interface ReferenceCorrectionDTO {
  word_index: number;
  original: string;
  replacement: string;
  start_s: number;
  end_s: number;
}

export interface TokenSupportDTO {
  supported_frames: number;
  supported_tokens: number;
  total_tokens: number;
  supported_latin_frames: number;
}

export interface RecognitionChunkDTO {
  input_start_s: number;
  input_end_s: number;
  ownership_start_s: number;
  ownership_end_s: number;
  text: string;
  language: string;
  raw_text?: string | null;
  raw_language?: string | null;
  language_policy?: string | null;
  alternative_text?: string | null;
  alternative_language?: string | null;
  raw_score?: number | null;
  alternative_score?: number | null;
  raw_support?: TokenSupportDTO | null;
  alternative_support?: TokenSupportDTO | null;
  support_frame_s?: number | null;
}

export interface UntimedRecognitionDTO {
  text: string;
  reason: string;
}

export interface ReferenceLineDTO {
  text: string;
  status: "aligned" | "unconfirmed";
  support: number;
  start_s: number | null;
  end_s: number | null;
  reason: string;
  unconfirmed_words: string[];
  recognized_variant: string | null;
  group?: number;
  canonical_log_score?: number | null;
  alternative_log_score?: number | null;
  acoustic_margin?: number | null;
  acoustic_log_odds?: number | null;
  acoustic_alternative?: string | null;
  context_start_s?: number | null;
  context_end_s?: number | null;
  provider_start_s?: number | null;
  provider_end_s?: number | null;
  provider_text?: string | null;
  proposed_text?: string | null;
  source_urls?: string[];
  verification_status?: "unchecked" | "corroborated" | "conflict" | "acoustically_verified";
}

export interface LyricSourceEvidenceDTO {
  url: string;
  title: string;
  content_sha256: string;
  artist: string;
  title_identity: string;
  identity_quote: string;
  lines: { line_index: number; text: string; quote: string }[];
}

export interface LyricSourceLookupDTO {
  status: "matched" | "no_evidence" | "unavailable" | "invalid";
  reason: string;
  model: string;
  policy: string;
  sources: LyricSourceEvidenceDTO[];
}

export interface ReferenceReviewDTO {
  status: "skipped" | "unavailable" | "not_found" | "rejected" | "matched" | "aligned" | "partial" | "unconfirmed" | "compared" | "corrected";
  reason: string;
  provider: string;
  source_url: string | null;
  record_id: number | null;
  artist: string | null;
  title: string | null;
  album: string | null;
  duration_s: number | null;
  agreement: number | null;
  corrections: ReferenceCorrectionDTO[];
  original_segments: TranscriptSegmentDTO[];
  original_words: AlignedWordDTO[];
  fetched_at?: string | null;
  cached?: boolean;
  alignment_model?: string | null;
  lines?: ReferenceLineDTO[];
  original_untimed?: UntimedRecognitionDTO[];
  provider_timing_status?: "absent" | "candidate" | "validated" | "rejected";
  provider_timing_reason?: string | null;
  synced_lyrics_sha256?: string | null;
  reviewed_source_url?: string | null;
  reviewed_sha256?: string | null;
  source_verification?: LyricSourceLookupDTO | null;
  source_verification_checked_at?: number | null;
  source_verification_expires_at?: number | null;
}

export interface JobDTO {
  id: number;
  song_id: number | null;
  status: JobStatus;
  position: number | null;
  progress: JobProgress;
  source_type: "url" | "upload";
  source_value: string;
  title: string | null;
  original_key: string | null;
  output_key: string | null;
  /** Changes when in-place regeneration publishes replacement outputs. */
  result_revision: string | null;
  options: SeparationOptions;
  manifest: StemManifestEntry[] | null;
  transcript: TranscriptDTO | null;
  /** The server requests a cached-source refresh for legacy or expired evidence. */
  lyrics_need_verification?: boolean;
  /** Absent in historical API payloads predating vocal pitch analysis. */
  pitch?: PitchAnalysisDTO | null;
  pitched_lyrics?: PitchedLyricsTrackDTO[] | null;
  /** Derived associations for ordered presentation lines, or null when unavailable. */
  lyric_pitch_lines: LyricPitchLineDTO[] | null;
  /** Actual persisted full-vocal reference availability. */
  has_pitch_vocals: boolean;
  error_message: string | null;
  created_at: number;
  has_original: boolean;
}

export type RomanizationMode = "romaji" | "pinyin" | "revised";
export type LyricViewMode = RomanizationMode | "english";
export interface LyricViewRow {
  source: string;
  prefix: string;
  key: string | null;
  text: string;
}
export interface LyricViewResult {
  work_id: number;
  revision: string | null;
  mode: LyricViewMode;
  model: string;
  language: string | null;
  values: Record<string, string>;
  rows: LyricViewRow[];
  pitched_lyrics: PitchedLyricsTrackDTO[];
}
export interface LyricViewStatus {
  request_id: string;
  status: "pending" | "done" | "failed";
  result: LyricViewResult | null;
  error: string | null;
}

export type BooleanOptionKey = {
  [K in keyof SeparationOptions]: SeparationOptions[K] extends boolean ? K : never;
}[keyof SeparationOptions];


/** What to show a user for a job: the resolved track title, else the raw source. */
export function jobLabel(job: Pick<JobDTO, "title" | "source_value">): string {
  return job.title ?? job.source_value;
}


export type SubmitResult =
  | { song_id: number; work_id: null; status: "done"; position: null; progress: null }
  | { song_id: number; work_id: number; status: "queued" | "running" | "done"; position: number | null; progress: JobProgress };

export interface DiskUsage {
  total_bytes: number;
  used_bytes: number;
  free_bytes: number;
  results_bytes: number;
  db_bytes: number;
}

export interface RecentJob {
  id: number;
  status: JobStatus;
  title: string | null;
  source_value: string;
  created_at: number;
}

export interface StatusDTO {
  total_jobs: number;
  counts: Record<string, number>;
  queue_concurrency: number;
  disk: DiskUsage;
  recent: RecentJob[];
  modal_app: string;
}

export interface AudioSource {
  url?: string;
  file?: File;
}

export interface SubmitInput extends AudioSource {
  options: SeparationOptions;
}

export interface KeyAnalysis {
  original_key: string | null;
}

export interface SourceMetadata {
  title: string | null;
}

export interface SongMatch {
  title: string;
  artists: string[];
  url: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  play_count: number | null;
  play_count_approximate: boolean;
}

type SongSearchStatus = { status: "pending" } | { status: "done"; songs: SongMatch[] };

const API_BASE = "/api";

export interface AuthInvite {
  id: string;
  code: string | null;
  status: "pending" | "activated" | "revoked";
  recipient_email: string | null;
  activated_at: number | null;
  created_at: number;
}

export interface AdminUser {
  id: string;
  email: string;
  is_admin: boolean;
  invite_limit: number | null;
  disabled: boolean;
}

export interface AdminUserActivity {
  registered_at: number | null;
  last_login_at: number | null;
  last_activity_at: number | null;
  invite_used: number;
  invites: Omit<AuthInvite, "code">[];
  jobs: { id: number; title: string | null; status: string; created_at: number; started_at: number | null; finished_at: number | null }[];
  searches: { id: string; query: string | null; status: "pending" | "completed" | "expired" | "failed"; created_at: number }[];
}

export interface AdminCacheSong {
  id: string;
  title: string | null;
  artist: string | null;
  bytes: number;
  regenerable: boolean;
  matched_jobs: number;
  unavailable_reason: string | null;
  /** `true` when no owner's library holds this source; null when unresolved. */
  deleted: boolean | null;
}


export interface AdminCache {
  songs: AdminCacheSong[];
  unattributed_bytes: number;
  selective_ready: boolean;
  busy: boolean;
  unsafe: boolean;
  unmatched_completed_jobs: number;
}

export type SongRegenerationStatus = "queued" | "clearing" | "running" | "done" | "failed";

export interface SongRegeneration {
  operation_id: number;
  song_id: string;
  title: string | null;
  status: SongRegenerationStatus;
  completed_jobs: number;
  total_jobs: number;
  error_message: string | null;
}

export interface SongRegenerationRequest {
  ids: string[];
}

export interface SongRegenerationResponse {
  operations: SongRegeneration[];
}

export function adminCache(): Promise<AdminCache> {
  return authRequest("/admin/cache");
}

/** `cleared` counts removed cache files, not selected songs. */
export function clearAdminCache(target: { ids: string[] } | { all: true }): Promise<{ cleared: number; reclaimed_bytes: number }> {
  return authRequest("/admin/cache/clear", jsonRequest("POST", target));
}

export function adminCacheRegenerations(): Promise<SongRegeneration[]> {
  return authRequest("/admin/cache/regenerations");
}

export function regenerateAdminCache(request: SongRegenerationRequest): Promise<SongRegeneration[]> {
  return authRequest<SongRegenerationResponse>("/admin/cache/regenerate", jsonRequest("POST", request))
    .then(result => result.operations);
}

export interface AuthProfile extends Omit<AdminUser, "disabled"> {
  invites: AuthInvite[];
}

export class AuthHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "AuthHttpError";
  }
}

const authEvents = new EventTarget();

export function onUnauthorized(listener: () => void): () => void {
  authEvents.addEventListener("unauthorized", listener);
  return () => authEvents.removeEventListener("unauthorized", listener);
}

async function authRequest<T>(path: string, init: RequestInit = {}, isPublic = false): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, { ...init, credentials: "include" });
  if (!response.ok) throw await responseError(response, !isPublic);
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

function jsonRequest(method: string, body: object): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export async function prepareLyricView(id: number, revision: string | null, mode: LyricViewMode, signal: AbortSignal): Promise<LyricViewResult> {
  let state = await authRequest<LyricViewStatus>(`/jobs/${id}/lyric-view`, {
    ...jsonRequest("POST", { revision, mode }), signal,
  });
  while (state.status === "pending") {
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException("Aborted", "AbortError")); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 750);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    state = await authRequest<LyricViewStatus>(`/jobs/${id}/lyric-view/${state.request_id}`, { signal, cache: "no-store" });
  }
  if (state.status === "failed" || !state.result) throw new Error(state.error ?? "Lyric conversion failed.");
  if (state.result.work_id !== id || state.result.revision !== revision || state.result.mode !== mode) {
    throw new Error("Song changed. Reopen its lyrics.");
  }
  return state.result;
}

export type LearningHint = "full" | "partial" | "first" | "hidden";
export type LearningRating = "remembered" | "hesitated" | "forgot";
export interface LearningDocument {
  document_version: string;
  lines: { id: string; text: string; onset_s: number | null; end_s: number | null; playback_end_s: number | null; onset_source: "provider-synced" | "acoustic" | "unknown" }[];
  sections: { id: string; label: string; start_s: number; end_s: number }[];
  saving_available: boolean;
  progress: { hint_level: LearningHint; section_id: string | null; line_id: string | null; difficulties: Record<string, number> };
}
export type LearningPreferences = {
  document_version: string;
  hint_level?: LearningHint;
  section_id?: string | null;
  line_id?: string | null;
};
export function learningProgress(id: number): Promise<LearningDocument> {
  return authRequest(`/jobs/${id}/learning-progress`, { cache: "no-store" });
}
export function saveLearningPreferences(id: number, preferences: LearningPreferences): Promise<LearningDocument> {
  return authRequest(`/jobs/${id}/learning-progress`, jsonRequest("PATCH", preferences));
}
export function reviewLearningLine(id: number, document_version: string, line_id: string, rating: LearningRating): Promise<LearningDocument> {
  return authRequest(`/jobs/${id}/learning-progress/reviews`, jsonRequest("POST", { document_version, line_id, rating }));
}

export function authStart(email: string, inviteCode?: string): Promise<{ message: string }> {
  return authRequest("/auth/start", jsonRequest("POST", { email, invite_code: inviteCode }), true);
}

export function authVerify(email: string, code: string, inviteCode?: string): Promise<{ email: string }> {
  return authRequest("/auth/verify", jsonRequest("POST", { email, code, invite_code: inviteCode }), true);
}

export function authMe(): Promise<AuthProfile> {
  return authRequest("/auth/me");
}

export function createInvite(): Promise<{ id: string; code: string }> {
  return authRequest("/auth/invites", { method: "POST" });
}

export function deleteInvite(id: string): Promise<void> {
  return authRequest(`/auth/invites/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function authLogout(): Promise<void> {
  return authRequest("/auth/logout", { method: "POST" });
}

export function authActivity(): Promise<void> {
  return authRequest("/auth/activity", { method: "POST" });
}

export function adminUsers(): Promise<AdminUser[]> {
  return authRequest("/admin/users");
}

export function adminUserActivity(id: string): Promise<AdminUserActivity> {
  return authRequest(`/admin/users/${encodeURIComponent(id)}/activity`);
}

export function grantInviteSlot(id: string): Promise<AdminUser> {
  return authRequest(`/admin/users/${encodeURIComponent(id)}/invite-slot`, { method: "POST" });
}

export function updateAdminUser(id: string, update: { invite_limit?: number; disabled?: boolean }): Promise<AdminUser> {
  return authRequest(`/admin/users/${encodeURIComponent(id)}`, jsonRequest("PATCH", update));
}

export function revokeUserSessions(id: string): Promise<void> {
  return authRequest(`/admin/users/${encodeURIComponent(id)}/revoke-sessions`, { method: "POST" });
}

const OPTION_KEYS: BooleanOptionKey[] = [
  "extract_vocals",
  "extract_instruments",
  "decrowd",
  "decrowd_vocals",
  "dereverb",
  "genders",
  "lead_backing",
  "drums",
  "extract_lyrics",
  "detect_pitch",
  "extract_pitched_lyrics",
];
function isTerminal(status: JobStatus): boolean {
  return status === "done" || status === "failed";
}

async function responseError(res: Response, notify = true): Promise<AuthHttpError> {
  if (notify && res.status === 401) authEvents.dispatchEvent(new Event("unauthorized"));
  let message = `Request failed with status ${res.status}`;
  try {
    const body = (await res.json()) as { detail?: unknown };
    if (typeof body?.detail === "string" && body.detail) message = body.detail;
  } catch {
    // Keep the generic message for non-JSON responses.
  }
  return new AuthHttpError(res.status, message);
}

export function audioSettingsError(options: SeparationOptions): string | null {
  if (!Number.isFinite(options.pitch_semitones)) {
    return "Pitch shift must be a finite number.";
  }
  if (!Number.isFinite(options.tempo_percent) || options.tempo_percent <= 0) {
    return "Tempo must be a positive, finite number.";
  }
  for (const mix of options.mixes) {
    const mixError = stemMixError(mix);
    if (mixError) return mixError;
    if (!mixIdValid(mix.id)) return "A mix has an invalid identifier.";
  }
  return null;
}

export async function submitJob(input: SubmitInput, songId?: number): Promise<SubmitResult> {
  const invalid = audioSettingsError(input.options);
  if (invalid) throw new Error(invalid);
  const form = new FormData();
  if (input.file) {
    form.append("file", input.file);
  } else if (input.url !== undefined) {
    form.append("url", input.url);
  }
  for (const key of OPTION_KEYS) {
    form.append(key, String(input.options[key]));
  }
  form.append("pitch_semitones", String(input.options.pitch_semitones));
  form.append("tempo_percent", String(input.options.tempo_percent));
  form.append("mixes", JSON.stringify(input.options.mixes));

  const res = await fetch(`${API_BASE}${songId === undefined ? "/jobs" : `/songs/${songId}/work`}`, {
    method: "POST",
    body: form,
    credentials: "include",
  });
  if (!res.ok) {
    throw await responseError(res);
  }
  return (await res.json()) as SubmitResult;
}

export function getSourceMetadata(url: string, signal?: AbortSignal): Promise<SourceMetadata> {
  const form = new FormData();
  form.append("url", url);
  return authRequest("/source-metadata", { method: "POST", body: form, signal });
}

export async function analyzeKey(source: AudioSource, signal: AbortSignal): Promise<KeyAnalysis> {
  const form = new FormData();
  if (source.file) form.append("file", source.file);
  else if (source.url !== undefined) form.append("url", source.url);
  const res = await fetch(`${API_BASE}/key-analysis`, {
    method: "POST",
    body: form,
    credentials: "include",
    signal,
  });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as KeyAnalysis;
}

/** Cancellation stops this browser's polling, not the remote model invocation. */
export async function searchSong(query: string, signal: AbortSignal): Promise<SongMatch[]> {
  const response = await fetch(`${API_BASE}/song-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: query.trim().replace(/\s+/gu, " ") }),
    credentials: "include",
    signal,
  });
  if (!response.ok) throw await responseError(response);
  const { search_id } = await response.json() as { search_id: string; status: "pending" };
  while (true) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, 2000);
      signal.addEventListener("abort", abort, { once: true });
    });
    signal.throwIfAborted();
    const poll = await fetch(`${API_BASE}/song-search/${encodeURIComponent(search_id)}`, {
      credentials: "include",
      signal,
    });
    if (!poll.ok) throw await responseError(poll);
    const result = await poll.json() as SongSearchStatus;
    if (result.status === "done") return result.songs;
  }
}

async function loadJob(url: string): Promise<JobDTO> {
  const res = await fetch(url, {
    credentials: "include",
  });
  if (!res.ok) {
    throw await responseError(res);
  }
  return (await res.json()) as JobDTO;
}

export async function getJob(id: number): Promise<JobDTO> {
  return loadJob(`${API_BASE}/jobs/${id}`);
}

export async function getOriginalKaraoke(id: number): Promise<JobDTO> {
  return loadJob(`${API_BASE}/jobs/${id}?original=true`);
}

export async function retryJob(id: number): Promise<SubmitResult> {
  const res = await fetch(`${API_BASE}/jobs/${id}/retry`, {
    method: "POST",
    credentials: "include",
  });
  if (!res.ok) {
    throw await responseError(res);
  }
  return (await res.json()) as SubmitResult;
}
export function analyzeBeats(id: number): Promise<SubmitResult> {
  return authRequest(`/jobs/${id}/analyze-beats`, { method: "POST" });
}

export type LibrarySort = "activity" | "usage" | "added";

export function listSongs(sort: LibrarySort = "activity"): Promise<SongSummary[]> {
  return authRequest(`/songs?sort=${sort}`);
}

export function getCurrentSong(): Promise<SongSummary | null> {
  return authRequest("/songs/current");
}

export function getSong(id: number): Promise<SongDetail> {
  return authRequest(`/songs/${id}`);
}

export function recordSongOpen(id: number): Promise<JobOpenDTO> {
  return authRequest(`/songs/${id}/open`, { method: "POST" });
}

export function deleteSong(id: number): Promise<void> {
  return authRequest(`/songs/${id}`, { method: "DELETE" });
}

export interface JobOpenDTO {
  id: number;
  open_count: number;
}


export async function getStatus(): Promise<StatusDTO> {
  const res = await fetch(`${API_BASE}/status`, { credentials: "include" });
  if (!res.ok) {
    throw await responseError(res);
  }
  return (await res.json()) as StatusDTO;
}

const withRevision = (url: string, revision?: string | null): string => {
  if (!revision) return url;
  return `${url}${url.includes("?") ? "&" : "?"}revision=${encodeURIComponent(revision)}`;
};

export function lyricsUrl(id: number, revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/lyrics`, revision);
}

export function lyricsDownloadUrl(id: number, revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/lyrics/download`, revision);
}

export function lyricsJsonDownloadUrl(id: number, revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/lyrics/download.json`, revision);
}

export function pitchDownloadUrl(id: number, revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/pitch`, revision);
}

export function pitchVocalsUrl(id: number, revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/pitch-reference/vocals`, revision);
}

export async function recoverPitchVocals(id: number): Promise<void> {
  const response = await fetch(pitchVocalsUrl(id), { method: "POST", credentials: "include" });
  if (!response.ok) throw await responseError(response);
}

export function pitchedLyricsDownloadUrl(id: number, label: string, format: "txt" | "odt" = "txt", revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/pitched-lyrics/${encodeURIComponent(label)}/download${format === "odt" ? "?format=odt" : ""}`, revision);
}

export function resultUrl(id: number, label: string, revision?: string | null): string {
  return withRevision(`${API_BASE}/jobs/${id}/results/${encodeURIComponent(label)}`, revision);
}


export function originalUrl(id: number): string {
  return `${API_BASE}/jobs/${id}/original`;
}

export function playbackUrl(audioUrl: string): string {
  return `${audioUrl}${audioUrl.includes("?") ? "&" : "?"}playback=1`;
}

export function subscribeToJob(
  id: number,
  onUpdate: (job: JobDTO) => void,
  onError?: () => void,
): () => void {
  let source: EventSource;
  let reconnectTimer: number | undefined;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(reconnectTimer);
    source.close();
  };

  const connect = () => {
    source = new EventSource(`${API_BASE}/jobs/${id}/events`, {
      withCredentials: true,
    });
    const current = source;
    current.onmessage = (event) => {
      if (closed || source !== current) return;
      const job = JSON.parse(event.data) as JobDTO;
      onUpdate(job);
      if (isTerminal(job.status)) close();
    };
    current.onerror = () => {
      if (closed || source !== current) return;
      // Native EventSource reconnects after transient network errors. Some
      // HTTP failures leave it CLOSED instead; reopen only that failed stream.
      if (current.readyState === EventSource.CLOSED && reconnectTimer === undefined) {
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = undefined;
          if (!closed) connect();
        }, 2000);
      }
      // EventSource exposes no HTTP status. Probe auth without treating every
      // stream interruption as a sign-out.
      void authMe().catch(() => {});
      onError?.();
    };
  };
  connect();

  return close;
}
