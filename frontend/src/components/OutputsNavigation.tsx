import { createEffect, createSignal, For, onCleanup, onMount, type Component } from "solid-js";
import OutputIcon from "~/components/OutputIcon";

export type OutputTarget = {
  kind: "karaoke" | "pitched-lyrics" | "lyrics" | "audio";
  id: string;
};

const labels: Record<OutputTarget["kind"], string> = {
  karaoke: "Karaoke",
  "pitched-lyrics": "Pitched lyrics",
  lyrics: "Lyrics",
  audio: "Audio",
};

interface MenuGesture {
  pointerId: number;
  startX: number;
  startY: number;
}

const OutputsNavigation: Component<{ targets: OutputTarget[]; visible: boolean }> = (props) => {
  let navigation: HTMLElement | undefined;
  let restore: HTMLButtonElement | undefined;
  let gesture: MenuGesture | undefined;
  let suppressClickUntil = 0;
  const [mobile, setMobile] = createSignal(false);
  const [dismissed, setDismissed] = createSignal(false);
  const [dragX, setDragX] = createSignal(0);
  const [dragY, setDragY] = createSignal(0);
  const collapsed = () => mobile() && dismissed();
  const available = () => props.visible && props.targets.length > 0;
  const resetGesture = () => {
    const pointerId = gesture?.pointerId;
    gesture = undefined;
    setDragX(0);
    setDragY(0);
    if (pointerId !== undefined && navigation?.hasPointerCapture(pointerId)) navigation.releasePointerCapture(pointerId);
  };
  const dismiss = () => {
    const focused = navigation?.contains(document.activeElement);
    setDismissed(true);
    if (focused) queueMicrotask(() => restore?.focus({ preventScroll: true }));
  };
  const startGesture = (event: PointerEvent) => {
    if (!mobile() || !event.isPrimary || event.button !== 0) return;
    suppressClickUntil = 0;
    if (event.pointerType === "mouse") return;
    gesture = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY };
  };
  const moveGesture = (event: PointerEvent) => {
    if (gesture?.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    const sideways = Math.abs(dx) >= Math.abs(dy);
    const distance = sideways ? Math.abs(dx) : dy;
    if (distance <= 8) return;
    if (!navigation!.hasPointerCapture(event.pointerId)) navigation!.setPointerCapture(event.pointerId);
    setDragX(sideways ? dx : 0);
    setDragY(sideways ? 0 : dy);
    suppressClickUntil = performance.now() + 350;
    event.preventDefault();
    if (distance >= 24) {
      resetGesture();
      dismiss();
    }
  };
  const finishGesture = (event: PointerEvent) => {
    if (gesture?.pointerId !== event.pointerId) return;
    moveGesture(event);
    resetGesture();
  };
  createEffect(() => {
    if (!mobile() || !available()) resetGesture();
  });
  const [measuredHeight, setMeasuredHeight] = createSignal(0);
  createEffect(() => {
    const measured = measuredHeight();
    const element = collapsed() ? restore : navigation;
    const height = element?.getBoundingClientRect().height || measured;
    document.documentElement.style.setProperty("--outputs-navigation-height", `${available() ? height : 0}px`);
  });
  onMount(() => {
    const preventSwipeClick = (event: MouseEvent) => {
      if (performance.now() < suppressClickUntil) { event.preventDefault(); event.stopPropagation(); }
    };
    navigation?.addEventListener("click", preventSwipeClick, true);
    const media = window.matchMedia?.("(max-width: 700px)");
    const updateMobile = () => {
      setMobile(media?.matches ?? false);
      if (!media?.matches) setDismissed(false);
    };
    updateMobile();
    media?.addEventListener("change", updateMobile);
    const update = () => setMeasuredHeight((collapsed() ? restore : navigation)?.getBoundingClientRect().height ?? 0);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (navigation) observer?.observe(navigation);
    if (restore) observer?.observe(restore);
    window.addEventListener("resize", update);
    update();
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      media?.removeEventListener("change", updateMobile);
      navigation?.removeEventListener("click", preventSwipeClick, true);
      document.documentElement.style.removeProperty("--outputs-navigation-height");
    });
  });

  return (
    <>
    <nav ref={navigation} class="outputs-navigation" aria-label="Song outputs" aria-description="Swipe sideways or down, or press Escape, to hide on mobile"
      hidden={!available() || collapsed()} style={{ transform: dragX() || dragY() ? `translate(${dragX()}px, ${dragY()}px)` : undefined }}
      onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={finishGesture}
      onPointerCancel={resetGesture} onLostPointerCapture={event => {
        if (event.target === navigation) resetGesture();
      }}
      onKeyDown={event => {
        if (mobile() && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); }
      }}>
      <For each={props.targets}>{(target) => (
        <a href={`#${target.id}`} aria-label={`Go to ${labels[target.kind]}`} onClick={(event) => {
          event.preventDefault();
          const destination = document.getElementById(target.id);
          if (!destination) return;
          const focusTarget = target.kind === "karaoke" ? document.getElementById("karaoke") ?? destination : destination;
          destination.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
          if (!focusTarget.hasAttribute("tabindex")) focusTarget.setAttribute("tabindex", "-1");
          focusTarget.focus({ preventScroll: true });
        }}>
          <OutputIcon kind={target.kind === "audio" ? "audio" : target.kind} label={labels[target.kind]} />
          <span>{labels[target.kind]}</span>
        </a>
      )}</For>
    </nav>
    <button ref={restore} type="button" class="outputs-navigation-restore" aria-label="Show output menu"
      title="Show output menu" hidden={!available() || !collapsed()} onClick={() => {
        suppressClickUntil = 0;
        setDismissed(false);
        queueMicrotask(() => navigation?.querySelector("a")?.focus({ preventScroll: true }));
      }}>⌃</button>
    </>
  );
};

export default OutputsNavigation;
