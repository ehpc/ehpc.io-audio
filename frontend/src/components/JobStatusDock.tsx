import { createEffect, createSignal, For, onCleanup, onMount, Show, type Component } from "solid-js";
import { jobLabel, type JobDTO } from "~/api";
import JobSteps, { phaseLabels } from "./JobSteps";
import { Tooltip, TooltipTrigger } from "~/components/tooltip";

interface DismissGesture {
  pointerId: number;
  startX: number;
  startY: number;
}

const JobStatusDock: Component<{ job: JobDTO; jobs: JobDTO[]; onView: () => void; onViewJob: (job: JobDTO) => void; onDismiss: () => void }> = (props) => {
  let dock: HTMLDivElement | undefined;
  let gesture: DismissGesture | undefined;
  const [dragX, setDragX] = createSignal(0);
  const [expanded, setExpanded] = createSignal(false);
  const dismissible = () => props.job.status === "done";
  const resetGesture = () => {
    const pointerId = gesture?.pointerId;
    gesture = undefined;
    setDragX(0);
    if (pointerId !== undefined && dock?.hasPointerCapture(pointerId)) dock.releasePointerCapture(pointerId);
  };
  createEffect(() => {
    props.job.id;
    props.job.status;
    resetGesture();
  });
  const startGesture = (event: PointerEvent) => {
    if (!dismissible() || !event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
    gesture = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY };
    dock!.setPointerCapture(event.pointerId);
  };
  const moveGesture = (event: PointerEvent) => {
    if (gesture?.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    setDragX(Math.abs(dx) > Math.abs(dy) ? dx : 0);
  };
  const finishGesture = (event: PointerEvent) => {
    if (gesture?.pointerId !== event.pointerId) return;
    const dx = Math.abs(event.clientX - gesture.startX);
    const dy = Math.abs(event.clientY - gesture.startY);
    resetGesture();
    if (dismissible() && dx >= 60 && dx > dy * 1.5) props.onDismiss();
  };
  onMount(() => {
    const root = document.documentElement;
    const update = () => root.style.setProperty("--job-dock-height", `${dock?.getBoundingClientRect().height ?? 0}px`);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (dock) observer?.observe(dock);
    window.addEventListener("resize", update);
    update();
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      root.style.removeProperty("--job-dock-height");
    });
  });
  const active = () => props.job.status === "queued" || props.job.status === "running";
  return (
    <div ref={dock} class="job-dock" role="status" aria-live="polite"
      data-dismissible={dismissible() ? "" : undefined}
      style={{ transform: dragX() ? `translateX(${dragX()}px)` : undefined }}
      onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={finishGesture}
      onPointerCancel={resetGesture} onLostPointerCapture={resetGesture}>
      <Show when={active()} fallback={<span class="job-dock-mark" aria-hidden="true">{props.job.status === "done" ? "✓" : "!"}</span>}>
        <span class="job-dock-spinner" aria-hidden="true" />
      </Show>
      <div class="job-dock-copy">
        <Tooltip text={jobLabel(props.job)}><TooltipTrigger as="strong">{jobLabel(props.job)}</TooltipTrigger></Tooltip>
        <span>{props.job.status === "queued" ? "Queued · Waiting to start" : props.job.status === "running" ? (props.job.progress.current ? phaseLabels[props.job.progress.current] : "Processing audio") : props.job.status === "done" ? "Complete" : "Failed"}</span>
        <Show when={props.job.status !== "failed"} fallback={<div class="job-steps-placeholder" aria-hidden="true" />}><JobSteps job={props.job} compact /></Show>
      </div>
      <button type="button" onClick={props.onView}>{active() ? "View progress" : props.job.status === "done" ? "View result" : "View error"}</button>
      <Show when={props.jobs.length > 1}>
        <button type="button" aria-expanded={expanded()} aria-controls="job-dock-queue" onClick={() => setExpanded(!expanded())}>
          {expanded() ? "Hide queue" : `Queue (${props.jobs.length})`}
        </button>
        <Show when={expanded()}>
          <div id="job-dock-queue" class="job-dock-queue" aria-label="Active songs">
            <For each={props.jobs}>{item =>
              <button type="button" class="job-dock-queue-item" onClick={() => { props.onViewJob(item); setExpanded(false); }}>
                <strong>{jobLabel(item)}</strong>
                <span>{item.status === "queued" ? "Queued · Waiting to start" : item.progress.current ? phaseLabels[item.progress.current] : "Processing audio"}</span>
                <JobSteps job={item} compact />
              </button>
            }</For>
          </div>
        </Show>
      </Show>
      <Show when={dismissible()}>
        <button type="button" class="job-dock-dismiss" aria-label="Dismiss completed song notification" onClick={props.onDismiss}>×</button>
      </Show>
    </div>
  );
};

export default JobStatusDock;
