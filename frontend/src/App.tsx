import { createEffect, createMemo, createSignal, onCleanup, onMount, Show, type Component } from "solid-js";
import * as Dialog from "@kobalte/core/dialog";
import type { JobDTO, LibrarySort, SongDetail, SongSummary } from "./api";
import { analyzeBeats, getCurrentSong, getJob, getSong, jobLabel, listSongs, recordSongOpen, retryJob, submitJob, subscribeToJob } from "./api";
import SubmitForm from "./components/SubmitForm";
import QueueStatus from "./components/QueueStatus";
import JobStatusDock from "./components/JobStatusDock";
import ResultsView, { type HistoryScrollRequest } from "./components/ResultsView";
import HistoryView from "./components/HistoryView";
import { useAuth } from "./AuthProvider";
import ProfileView from "./ProfileView";
import AdminView from "./AdminView";
import { Button } from "~/components/button";
import { Tooltip, TooltipTrigger } from "~/components/tooltip";
import { pauseOtherMedia } from "~/lib/mediaSession";
import OutputsNavigation, { type OutputTarget } from "./components/OutputsNavigation";

interface SongSelectionOptions {
  scroll?: boolean;
  acknowledge?: boolean;
  userSelection?: boolean;
}

const App: Component = () => {
  const [job, setJob] = createSignal<JobDTO | null>(null);
  const [trackedJob, setTrackedJob] = createSignal<JobDTO | null>(null);
  const [activeJobs, setActiveJobs] = createSignal<JobDTO[]>([]);
  const [selectedId, setSelectedId] = createSignal<number | null>(null);
  const [detail, setDetail] = createSignal<SongDetail | null>(null);
  const [augmentation, setAugmentation] = createSignal<SongSummary | null>(null);
  const augmentationTarget = () => {
    const target = augmentation();
    return target && detail()?.summary.id === target.id ? detail()!.summary : target;
  };
  const [submissionNotice, setSubmissionNotice] = createSignal("");
  const [history, setHistory] = createSignal<SongSummary[]>([]);
  const [historyScrollRequest, setHistoryScrollRequest] = createSignal<HistoryScrollRequest | null>(null);
  const [resultsRefreshToken, setResultsRefreshToken] = createSignal(0);
  const [librarySort, setLibrarySort] = createSignal<LibrarySort>("activity");
  const [selectedJobRefreshError, setSelectedJobRefreshError] = createSignal<string | null>(null);
  const [retryingId, setRetryingId] = createSignal<number | null>(null);
  const [retryError, setRetryError] = createSignal<{ jobId: number; message: string } | null>(null);
  const auth = useAuth();
  const [tab, setTab] = createSignal<"workspace" | "profile" | "admin">("workspace");
  const [accountError, setAccountError] = createSignal("");
  const [mobileLibrary, setMobileLibrary] = createSignal(false);
  const [libraryOpen, setLibraryOpen] = createSignal(false);
  const [modalOpen, setModalOpen] = createSignal(false);
  const subscriptions = new Map<number, () => void>();
  const workSnapshots = new Map<number, JobDTO>();
  const canonicalSongs = new Map<number, number>();
  const canonicalSong = (id: number): number => {
    while (canonicalSongs.has(id)) id = canonicalSongs.get(id)!;
    return id;
  };
  const workOwners = new Map<number, number>();
  const workRefreshVersions = new Map<number, number>();
  let trackedSongId: number | null = null;
  let restoringSongId: number | null = null;
  let openedDuringRestore: number | null = null;
  let selectedWorkId: number | null = null;
  const deletedSongIds = new Set<number>();
  let selectionGeneration = 0;
  let selectedRevision = 0;
  let historyRevision = 0;
  let openQueue = Promise.resolve();
  let openVersion = 0;
  let active = true;
  let sourceTarget: HTMLDivElement | undefined;
  let historyScrollToken = 0;
  let progressTarget: HTMLDivElement | undefined;
  let libraryTrigger: HTMLButtonElement | undefined;
  let selectedFromLibrary = false;
  let viewingFromLibrary = false;
  const dismissedJobKey = "dismissed-completed-job";
  const isDismissedJob = (id: number) => {
    try { return sessionStorage.getItem(dismissedJobKey) === String(id); }
    catch { return false; }
  };
  const rememberDismissedJob = (id: number) => {
    try { sessionStorage.setItem(dismissedJobKey, String(id)); } catch { /* Storage may be unavailable. */ }
  };
  const dismissCompletedJob = (songId: number, workId: number) => {
    const tracked = trackedJob();
    if (!tracked || tracked.id !== workId || tracked.status !== "done" || trackedSongId !== songId) return;
    rememberDismissedJob(tracked.id);
    setTrackedJob(null);
    trackedSongId = null;
  };
  const completedWorkId = createMemo(() => trackedJob()?.status === "done" ? trackedJob()!.id : null);
  const dismissTrackedCompletion = () => {
    const workId = completedWorkId();
    if (workId !== null && trackedSongId !== null) dismissCompletedJob(trackedSongId, workId);
  };
  createEffect(() => {
    const workId = completedWorkId();
    if (workId === null) return;
    const timeout = window.setTimeout(() => {
      if (trackedSongId !== null) dismissCompletedJob(trackedSongId, workId);
    }, 8_000);
    onCleanup(() => window.clearTimeout(timeout));
  });
  const orderedHistory = history;

  onMount(() => {
    const query = window.matchMedia?.("(max-width: 1000px)");
    if (!query) return;
    const update = () => { setMobileLibrary(query.matches); if (!query.matches) setLibraryOpen(false); };
    update();
    query.addEventListener("change", update);
    onCleanup(() => query.removeEventListener("change", update));
  });
  onMount(() => {
    const update = () => setModalOpen(Boolean(document.fullscreenElement || document.querySelector('[role="dialog"][aria-modal="true"]')));
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("fullscreenchange", update);
    update();
    onCleanup(() => { observer.disconnect(); document.removeEventListener("fullscreenchange", update); });
  });

  onMount(() => {
    // Only announced starts may be preempted: a newer play() can precede its queued event.
    const playing = new Set<HTMLAudioElement>();
    const pauseOtherAudio = (event: Event) => {
      const current = event.target;
      if (!(current instanceof HTMLAudioElement) || current.paused) return;
      for (const audio of playing) if (audio.paused) playing.delete(audio);
      pauseOtherMedia(current, playing);
      playing.add(current);
    };
    const forgetPausedAudio = (event: Event) => {
      const current = event.target;
      if (current instanceof HTMLAudioElement && current.paused) playing.delete(current);
    };
    document.addEventListener("play", pauseOtherAudio, true);
    document.addEventListener("pause", forgetPausedAudio, true);
    onCleanup(() => {
      document.removeEventListener("play", pauseOtherAudio, true);
      document.removeEventListener("pause", forgetPausedAudio, true);
      playing.clear();
    });
  });

  const refreshHistory = async (initial = false, generation = selectionGeneration) => {
    const revision = ++historyRevision;
    const selected = selectedId();
    try {
      const songs = await listSongs(librarySort());
      if (revision !== historyRevision) return;
      const visible = songs.filter(song => !deletedSongIds.has(song.id));
      setHistory(visible);
      for (const song of visible) for (const workId of song.active_work_ids) watchWork(workId, song.id);
      if (initial && generation === selectionGeneration && selectedId() === null && visible.length > 0) {
        selectSong(orderedHistory()[0], { acknowledge: false, userSelection: false });
      }
      if (selected !== null && selectedId() === selected &&
        detail()?.summary.id === selected && !songs.some(song => song.id === selected)) {
        void refreshSelectedSong(selected);
      }
    } catch { /* Keep the last successful library listing. */ }
  };
  const adoptSong = (oldId: number, canonicalId: number) => {
    oldId = canonicalSong(oldId);
    canonicalId = canonicalSong(canonicalId);
    if (oldId === canonicalId) return;
    canonicalSongs.set(oldId, canonicalId);
    for (const [workId, owner] of workOwners) if (owner === oldId) workOwners.set(workId, canonicalId);
    if (trackedSongId === oldId) trackedSongId = canonicalId;
    if (selectedId() === oldId) {
      setSelectedId(canonicalId);
      setAugmentation(target => target?.id === oldId ? { ...target, id: canonicalId } : target);
      void refreshSelectedSong(canonicalId);
    }
    void refreshHistory();
  };

  const refreshSelectedSong = async (id: number, scrollToken?: number, refreshWork = false, acknowledgedWorkId: number | null = null) => {
    const revision = ++selectedRevision;
    try {
      const next = await getSong(id);
      if (revision !== selectedRevision || selectedId() !== id || deletedSongIds.has(id)) return;
      const workId = selectedWorkId !== null && next.summary.active_work_ids.includes(selectedWorkId)
        ? selectedWorkId : next.summary.latest_work_id;
      selectedWorkId = workId;
      for (const workId of next.summary.active_work_ids) watchWork(workId, id);
      setDetail(next);
      setSelectedJobRefreshError(null);
      if (acknowledgedWorkId !== null) {
        if (restoringSongId === id) openedDuringRestore = acknowledgedWorkId;
        dismissCompletedJob(id, acknowledgedWorkId);
      }
      if (refreshWork || job()?.id !== workId) {
        const selection = selectionGeneration;
        const previousSnapshot = workSnapshots.get(workId);
        const workVersion = (workRefreshVersions.get(workId) ?? 0) + 1;
        workRefreshVersions.set(workId, workVersion);
        void getJob(workId).then(work => {
          if (selection !== selectionGeneration || selectedId() !== id || selectedWorkId !== workId || workRefreshVersions.get(workId) !== workVersion) return;
          const currentSnapshot = workSnapshots.get(workId);
          const latest = currentSnapshot !== previousSnapshot ? currentSnapshot! : work;
          workSnapshots.set(workId, latest);
          if (latest.song_id != null && canonicalSong(latest.song_id) !== id) adoptSong(id, latest.song_id);
          setJob(latest);
          if (trackedJob()?.id === workId) setTrackedJob(latest);
        }).catch(() => {});
      }
      if (scrollToken !== undefined) setHistoryScrollRequest({ jobId: id, token: scrollToken });
      return next;
    } catch (error) {
      if (revision !== selectedRevision || selectedId() !== id) return;
      const workId = job()?.id ?? selectedWorkId;
      if (workId !== null) {
        try {
          const latest = await getJob(workId);
          if (revision !== selectedRevision || selectedId() !== id) return;
          if (latest.song_id != null && canonicalSong(latest.song_id) !== id) { adoptSong(id, latest.song_id); return; }
        } catch { /* Preserve the original refresh error. */ }
      }
      setSelectedJobRefreshError(`Could not refresh this song. ${error instanceof Error ? error.message : ""}`);
    }
  };

  const updateActiveWork = (next: JobDTO, owner: number) => {
    const previous = trackedJob();
    const jobs = activeJobs().filter(item => item.id !== next.id);
    if (next.status === "queued" || next.status === "running") {
      const index = activeJobs().findIndex(item => item.id === next.id);
      if (index < 0) jobs.push(next);
      else jobs.splice(Math.min(index, jobs.length), 0, next);
    }
    jobs.sort((a, b) => {
      if (a.status !== b.status) return a.status === "running" ? -1 : 1;
      return a.status === "queued" ? (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) : 0;
    });
    setActiveJobs(jobs);
    const primary = jobs[0];
    if (primary) {
      trackedSongId = workOwners.get(primary.id) ?? primary.song_id;
      setTrackedJob(primary);
    } else if (previous?.id === next.id) {
      trackedSongId = owner;
      setTrackedJob(next);
    }
  };

  const watchWork = (workId: number, songId: number) => {
    if (subscriptions.has(workId)) return;
    workOwners.set(workId, canonicalSong(songId));
    if (workSnapshots.get(workId)?.status === "done" || workSnapshots.get(workId)?.status === "failed") return;
    let valid = true;
    let version = 0;
    const apply = (next: JobDTO) => {
      const owner = workOwners.get(workId) ?? songId;
      if (!valid || next.id !== workId || deletedSongIds.has(owner)) return;
      if (next.song_id != null && canonicalSong(next.song_id) !== owner) adoptSong(owner, next.song_id);
      const canonicalId = workOwners.get(workId) ?? owner;
      version++;
      workSnapshots.set(workId, next);
      if (selectedId() === canonicalId && job()?.id === workId) setJob(next);
      updateActiveWork(next, canonicalId);
      if (trackedJob()?.id === workId) setTrackedJob(next);
      if (next.status === "done" || next.status === "failed") {
        subscriptions.delete(workId);
        valid = false;
        void refreshHistory();
        if (selectedId() === canonicalId) void refreshSelectedSong(canonicalId);
      }
    };
    const close = subscribeToJob(workId, apply, async () => {
      const previous = version;
      try {
        const snapshot = await getJob(workId);
        if (version === previous) apply(snapshot);
      } catch { /* Retain the last known state. */ }
    });
    subscriptions.set(workId, () => { valid = false; close(); });
    const previous = version;
    void getJob(workId).then(snapshot => { if (valid && version === previous) apply(snapshot); }).catch(() => {});
  };
  const sourceRefreshes = new Set<string>();
  const refreshLyricSources = (current: JobDTO) => {
    const songId = selectedId();
    const summary = detail()?.summary;
    if (!current.lyrics_need_verification || current.status !== "done" || songId === null ||
      current.song_id !== songId || summary?.id !== songId || summary.active_work_ids.length > 0) return;
    const key = `${songId}:${current.id}:${current.result_revision ?? "legacy"}`;
    if (sourceRefreshes.has(key)) return;
    sourceRefreshes.add(key);
    setSubmissionNotice("Checking lyric sources in the background. Current audio remains available.");
    void submitJob({ options: current.options }, songId).then(result => {
      if (result.work_id !== null) watchWork(result.work_id, result.song_id);
      if (selectedId() === songId) void refreshSelectedSong(songId);
      void refreshHistory();
    }).catch(error => {
      if (selectedId() === songId) setSelectedJobRefreshError(
        `Could not refresh lyric verification. ${error instanceof Error ? error.message : ""}`,
      );
    });
  };
  createEffect(() => { const current = job(); if (current) refreshLyricSources(current); });
  let initialLibrarySort = true;
  createEffect(() => {
    librarySort();
    if (initialLibrarySort) { initialLibrarySort = false; return; }
    void refreshHistory();
  });
  onCleanup(() => {
    active = false;
    historyRevision++;
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    subscriptions.clear();
  });

  onMount(() => {
    const root = document.documentElement;
    const action = document.querySelector<HTMLElement>(".workspace-action");
    const updateAction = () => {
      const rect = action?.getBoundingClientRect();
      const sticky = action && rect && getComputedStyle(action).position === "sticky" &&
        rect.bottom >= innerHeight - 1 && rect.top < innerHeight && rect.bottom <= innerHeight + 1;
      root.style.setProperty("--job-action-height", sticky ? `${rect.height}px` : "0px");
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateAction);
    if (action) observer?.observe(action);
    window.addEventListener("scroll", updateAction, { passive: true });
    window.addEventListener("resize", updateAction);
    let focusFrame = 0;
    const updateAfterFocus = () => {
      cancelAnimationFrame(focusFrame);
      focusFrame = requestAnimationFrame(updateAction);
    };
    document.addEventListener("focusin", updateAfterFocus);
    document.addEventListener("focusout", updateAfterFocus);
    updateAction();
    createEffect(() => {
      tab();
      const frame = requestAnimationFrame(updateAction);
      onCleanup(() => cancelAnimationFrame(frame));
    });
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener("scroll", updateAction);
      window.removeEventListener("resize", updateAction);
      cancelAnimationFrame(focusFrame);
      document.removeEventListener("focusin", updateAfterFocus);
      document.removeEventListener("focusout", updateAfterFocus);
      root.style.removeProperty("--job-action-height");
    });
  });

  const selectSong = (song: SongSummary, options: SongSelectionOptions = {}) => {
    const tracked = trackedJob();
    const acknowledgedWorkId = options.acknowledge === false ? null : tracked?.status === "done" && trackedSongId === song.id
      ? tracked.id : !tracked && restoringSongId === song.id && song.status === "done" ? song.latest_work_id : null;
    setResultsRefreshToken(value => value + 1);
    if (options.userSelection !== false) selectionGeneration++;
    selectedWorkId = song.latest_work_id;
    if (selectedId() !== song.id) {
      selectedRevision++;
      setDetail(null);
      setJob(null);
      setSelectedId(song.id);
    }
    setAugmentation(null);
    setSubmissionNotice("");
    setHistoryScrollRequest(null);
    void refreshSelectedSong(song.id, options.scroll ? ++historyScrollToken : undefined, true, acknowledgedWorkId);
    for (const workId of song.active_work_ids) watchWork(workId, song.id);
  };
  const viewJob = (tracked: JobDTO, songId: number) => {
    const selection = selectionGeneration;
    const open = (song: SongSummary) => {
      if (selection !== selectionGeneration || deletedSongIds.has(songId) ||
        (trackedJob()?.id !== tracked.id && !activeJobs().some(item => item.id === tracked.id))) return;
      selectSong(song);
      selectedWorkId = tracked.id;
      setJob(workSnapshots.get(tracked.id) ?? tracked);
      setTab("workspace");
      if (libraryOpen()) { viewingFromLibrary = true; selectedFromLibrary = false; setLibraryOpen(false); }
      else requestAnimationFrame(() => { progressTarget?.scrollIntoView({ block: "start", behavior: "auto" }); progressTarget?.focus({ preventScroll: true }); });
    };
    const song = history().find(item => item.id === songId);
    if (song) open(song);
    else void getSong(songId).then(result => open(result.summary)).catch(() => setSelectedJobRefreshError("Could not open the tracked song."));
  };
  const viewTrackedJob = () => {
    const tracked = trackedJob();
    if (tracked && trackedSongId !== null) viewJob(tracked, trackedSongId);
  };
  onMount(() => {
    const generation = selectionGeneration;
    void refreshHistory(true, generation);
    void (async () => {
      try {
        const current = await getCurrentSong();
        if (!current) return;
        restoringSongId = current.id;
        const latest = workSnapshots.get(current.latest_work_id) ?? await getJob(current.latest_work_id);
        if (openedDuringRestore === latest.id && latest.status === "done") rememberDismissedJob(latest.id);
        restoringSongId = null;
        if (!trackedJob() && !(latest.status === "done" && (openedDuringRestore === latest.id || isDismissedJob(latest.id)))) {
          trackedSongId = current.id;
          setTrackedJob(latest);
          if (latest.status === "queued" || latest.status === "running") {
            workSnapshots.set(latest.id, latest);
            updateActiveWork(latest, current.id);
            watchWork(latest.id, current.id);
          }
        }
      } catch { restoringSongId = null; /* Retain the independently loaded history selection. */ }
    })();
  });
  const onSubmitted = (newJob: JobDTO | null, songId: number, token?: number, targetSongId?: number) => {
    const select = token === undefined || token === selectionGeneration;
    if (select) {
      selectionGeneration++;
      selectedWorkId = newJob?.id ?? (selectedId() === songId ? selectedWorkId : null);
      if (selectedId() !== songId) { selectedRevision++; setDetail(null); setSelectedId(songId); }
      setSubmissionNotice(newJob ? "" : "Those outputs are already available.");
      setJob(newJob);
      setLibraryOpen(false);
      setHistoryScrollRequest(null);
      if (targetSongId !== undefined) {
        setAugmentation(target => target && (target.id === targetSongId || target.id === songId) ? { ...target, id: songId } : target);
      }
      void refreshSelectedSong(songId);
    }
    if (newJob) {
      workOwners.set(newJob.id, songId);
      workSnapshots.set(newJob.id, newJob);
      if (newJob.status === "queued" || newJob.status === "running") {
        updateActiveWork(newJob, songId);
        watchWork(newJob.id, songId);
      } else if (activeJobs().length === 0) {
        trackedSongId = songId;
        setTrackedJob(newJob);
      }
    }
    void refreshHistory();
  };
  const onAnalyzeBeats = async (source: JobDTO) => {
    const token = selectionGeneration;
    const result = await analyzeBeats(source.id);
    onSubmitted(result.work_id === null ? null : {
      ...source, id: result.work_id, song_id: result.song_id, status: result.status,
      position: result.position, progress: result.progress, error_message: null,
    }, result.song_id, token);
  };
  const retrySelectedJob = async () => {
    const failed = job();
    if (!failed || failed.status !== "failed" || retryingId() !== null) return;
    const token = selectionGeneration;
    setRetryingId(failed.id);
    setRetryError(null);
    try {
      const result = await retryJob(failed.id);
      onSubmitted(result.work_id === null ? null : { ...failed, id: result.work_id, song_id: result.song_id, status: result.status, position: result.position, progress: result.progress, error_message: null }, result.song_id, token);
    } catch (error) {
      setRetryError({ jobId: failed.id, message: error instanceof Error ? error.message : "Could not retry this job." });
    } finally { setRetryingId(null); }
  };
  const onHistorySelect = (selected: SongSummary) => {
    ++historyRevision;
    const version = ++openVersion;
    openQueue = openQueue.then(async () => {
      if (!active) return;
      if (deletedSongIds.has(selected.id)) {
        if (version === openVersion) void refreshHistory();
        return;
      }
      try {
        await recordSongOpen(selected.id);
      } catch { /* The selection remains available even if its open was not recorded. */ }
      if (active && version === openVersion) void refreshHistory();
    });
    selectSong(selected, { scroll: true });
    if (libraryOpen()) { selectedFromLibrary = true; setLibraryOpen(false); }
  };
  const onReset = () => {
    selectionGeneration++;
    selectedRevision++;
    selectedWorkId = null;
    setSelectedId(null);
    setDetail(null);
    setJob(null);
    setAugmentation(null);
    setSelectedJobRefreshError(null);
    setHistoryScrollRequest(null);
  };
  const isActive = () => job()?.status === "queued" || job()?.status === "running";
  const onDeleted = (id: number) => {
    deletedSongIds.add(id);
    historyRevision++;
    setHistory(items => items.filter(item => item.id !== id));
    const remaining = activeJobs().filter(item => workOwners.get(item.id) !== id);
    for (const [workId, owner] of workOwners) if (owner === id) {
      subscriptions.get(workId)?.();
      subscriptions.delete(workId);
      workOwners.delete(workId);
    }
    setActiveJobs(remaining);
    if (trackedSongId === id && remaining.length) {
      const primary = remaining[0];
      trackedSongId = workOwners.get(primary.id) ?? primary.song_id;
      setTrackedJob(primary);
    }
    if (trackedSongId === id) { setTrackedJob(null); trackedSongId = null; }
    if (selectedId() === id) onReset();
  };
  const selectTab = (next: "workspace" | "profile" | "admin") => {
    setTab(next);
    if (next === "workspace") {
      setResultsRefreshToken(value => value + 1);
      void refreshHistory();
      const id = selectedId();
      if (id !== null) {
        const tracked = trackedJob();
        const summary = detail()?.summary;
        const workId = tracked?.status === "done" && trackedSongId === id
          ? tracked.id : !tracked && restoringSongId === id && summary?.status === "done" ? summary.latest_work_id : null;
        void refreshSelectedSong(id, undefined, true, workId);
      }
    }
  };
  const LibraryHistory = () => <HistoryView jobs={orderedHistory()} selectedId={selectedId()} sort={librarySort()} onSortChange={setLibrarySort} onSelect={onHistorySelect} onDeleted={onDeleted} />;
  const outputTargets = createMemo<OutputTarget[]>(() => {
    const song = detail();
    if (!song) return [];
    const targets: OutputTarget[] = [];
    if (song.variants.some(v => v.karaoke_work_id !== null)) targets.push({ kind: "karaoke", id: "song-karaoke" });
    if (song.variants.some(v => v.pitched_lyrics_work_id !== null)) targets.push({ kind: "pitched-lyrics", id: "song-pitched-lyrics" });
    if (song.variants.some(v => v.lyrics_work_id !== null)) targets.push({ kind: "lyrics", id: "song-lyrics" });
    if (song.summary.has_original || song.variants.some(v => v.outputs.length)) targets.push({ kind: "audio", id: "song-audio" });
    return targets;
  });

  return (
    <main class="app-shell">
      <header class="app-header">
        <h1>ehpc's Vocal Tools</h1>
      </header>
      <nav class="account-nav" aria-label="Account navigation">
        <div class="account-tabs">
          <Button variant={tab() === "workspace" ? "secondary" : "ghost"} aria-pressed={tab() === "workspace"} onClick={() => selectTab("workspace")}>Workspace</Button>
          <Button variant={tab() === "profile" ? "secondary" : "ghost"} aria-pressed={tab() === "profile"} onClick={() => selectTab("profile")}>Profile</Button>
          <Show when={auth.profile().is_admin}><Button variant={tab() === "admin" ? "secondary" : "ghost"} aria-pressed={tab() === "admin"} onClick={() => selectTab("admin")}>Admin</Button></Show>
        </div>
        <div class="account-actions"><span>{auth.profile().email}</span><Button variant="outline" onClick={() => { setAccountError(""); void auth.logout().catch((error) => setAccountError(error instanceof Error ? error.message : "Could not sign out.")); }}>Sign out</Button></div>
      </nav>
      <Show when={accountError()}><p role="alert" class="auth-error">{accountError()}</p></Show>
      <Show when={tab() === "profile"}><ProfileView profile={auth.profile()} refresh={auth.refresh} /></Show>
      <Show when={tab() === "admin" && auth.profile().is_admin}><AdminView /></Show>
      <div hidden={tab() !== "workspace"}>
      <div class="library-workspace">
        <Show when={!mobileLibrary()}>
          <aside class="library-rail" aria-label="Library"><h2>Library</h2><LibraryHistory /></aside>
        </Show>
        <div class="library-main">
          <Show when={mobileLibrary()}>
            <Dialog.Root open={libraryOpen()} onOpenChange={setLibraryOpen}>
              <Dialog.Trigger as={Button} ref={libraryTrigger} type="button" variant="outline" class="library-trigger">Library <span aria-hidden="true">Browse ›</span></Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay class="library-overlay" />
                <Dialog.Content class="library-drawer" onCloseAutoFocus={event => {
                  if (viewingFromLibrary) {
                    event.preventDefault();
                    viewingFromLibrary = false;
                    requestAnimationFrame(() => {
                      progressTarget?.scrollIntoView({ block: "start", behavior: "auto" });
                      progressTarget?.focus({ preventScroll: true });
                    });
                  } else if (selectedFromLibrary) {
                    event.preventDefault();
                    selectedFromLibrary = false;
                    libraryTrigger?.focus({ preventScroll: true });
                  }
                }}>
                  <div class="library-drawer-header"><Dialog.Title>Library</Dialog.Title><Dialog.CloseButton as={Button} type="button" variant="outline" aria-label="Close library">Close</Dialog.CloseButton></div>
                  <Dialog.Description class="sr-only">Choose a song to open its results.</Dialog.Description>
                  <Show when={trackedJob()}>{tracked => <Button type="button" variant="outline" onClick={viewTrackedJob}>View {tracked().status === "done" ? "result" : tracked().status === "failed" ? "error" : "progress"}</Button>}</Show>
                  <LibraryHistory />
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          </Show>
          <Show when={selectedJobRefreshError()}><p role="alert" class="auth-error">{selectedJobRefreshError()}</p></Show>
          <Show when={submissionNotice()}><p role="status">{submissionNotice()}</p></Show>
      <div ref={sourceTarget} tabIndex={-1}>
        <SubmitForm onSubmitted={onSubmitted} selectionToken={() => selectionGeneration} target={augmentationTarget()} onClearTarget={() => setAugmentation(null)} />
      </div>

      <Show when={selectedId() !== null}>
        <div class="processing-results" ref={progressTarget} tabIndex={-1}>
          <Show when={detail()}>{song => <>
            <div class="mb-4 flex min-w-0 flex-wrap items-center gap-3">
              <h2 class="min-w-0 flex-1 break-words text-2xl font-bold [overflow-wrap:anywhere]">{jobLabel(song().summary)}</h2>
              <Tooltip text="Choose additional stems, lyrics, or variants while keeping existing results."><TooltipTrigger as={Button} type="button" variant="outline" onClick={() => {
                setAugmentation(song().summary);
                requestAnimationFrame(() => {
                  sourceTarget?.scrollIntoView({ block: "start", behavior: "instant" });
                  sourceTarget?.focus({ preventScroll: true });
                });
              }}>Add outputs</TooltipTrigger></Tooltip>
            </div>
          </>}</Show>
          <Show when={isActive()}>
            <QueueStatus job={job()!} />
          </Show>
          <Show when={detail()}>{song =>
            <ResultsView detail={song()} onReset={onReset} scrollRequest={historyScrollRequest()} refreshToken={resultsRefreshToken()} onVerificationNeeded={refreshLyricSources} onAnalyzeBeats={onAnalyzeBeats} onStaleDetail={id => { if (selectedId() === id) void refreshSelectedSong(id); }} />
          }</Show>
          <Show when={job()?.status === "failed"}>
            <section role="alert">
              <h2>Processing failed</h2>
              <p>{job()?.error_message || "The job failed."}</p>
              <Show when={detail()?.summary.has_original || detail()?.variants.length}><p>Previously generated outputs remain available.</p></Show>
              <Show when={retryError()?.jobId === job()?.id}><p>{retryError()!.message}</p></Show>
              <Button type="button" variant="outline" class="min-h-11" disabled={retryingId() !== null} onClick={() => void retrySelectedJob()}>
                {retryingId() === job()?.id ? "Retrying..." : "Retry"}
              </Button>
            </section>
          </Show>
        </div>
      </Show>
        </div>
      </div>


      </div>
      <OutputsNavigation targets={outputTargets()} visible={tab() === "workspace" && !libraryOpen() && !modalOpen()} />
      <Show when={trackedJob()}>{tracked => <JobStatusDock job={tracked()} jobs={activeJobs()} onView={viewTrackedJob} onViewJob={item => {
        const owner = workOwners.get(item.id) ?? item.song_id;
        if (owner !== null) viewJob(item, owner);
      }} onDismiss={dismissTrackedCompletion} />}</Show>
    </main>
  );
};

export default App;
