import { fireEvent, render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import OutputsNavigation from "./OutputsNavigation";

const targets = [{ kind: "lyrics" as const, id: "lyrics-output" }];

function mobileNavigation() {
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const { container } = render(() => <>
    <OutputsNavigation targets={targets} visible />
    <section id="lyrics-output" tabIndex={-1}><audio aria-label="Current song audio" /></section>
  </>);
  const navigation = screen.getByRole("navigation", { name: "Song outputs" });
  navigation.setPointerCapture = vi.fn();
  navigation.hasPointerCapture = vi.fn().mockReturnValue(false);
  navigation.releasePointerCapture = vi.fn();
  container.querySelector<HTMLElement>("#lyrics-output")!.scrollIntoView = vi.fn();
  return { navigation, container, audio: container.querySelector("audio") };
}

function pointer(navigation: HTMLElement, type: string, dx = 0, dy = 0, pointerType = "touch") {
  fireEvent(navigation, Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    pointerId: 1, isPrimary: true, button: 0, pointerType, clientX: 100 + dx, clientY: 100 + dy,
  }));
}

describe("OutputsNavigation", () => {
  it("scrolls to and focuses an available output without replacing its media", async () => {
    const { container } = render(() => <>
      <OutputsNavigation targets={targets} visible />
      <section id="lyrics-output" tabIndex={-1}><audio aria-label="Current song audio" /></section>
    </>);
    const destination = container.querySelector<HTMLElement>("#lyrics-output")!;
    const audio = container.querySelector("audio")!;
    destination.scrollIntoView = vi.fn();
    await userEvent.click(screen.getByRole("link", { name: "Go to Lyrics" }));
    expect(destination).toHaveFocus();
    expect(container.querySelector("audio")).toBe(audio);
  });
  it("focuses the inner karaoke keyboard target instead of its scroll wrapper", async () => {
    const { container } = render(() => <>
      <OutputsNavigation targets={[{ kind: "karaoke", id: "song-karaoke" }]} visible />
      <section id="song-karaoke"><div id="karaoke" tabIndex={0} /></section>
    </>);
    container.querySelector<HTMLElement>("#song-karaoke")!.scrollIntoView = vi.fn();
    await userEvent.click(screen.getByRole("link", { name: "Go to Karaoke" }));
    expect(container.querySelector("#karaoke")).toHaveFocus();
  });

  it("hides navigation when shortcuts or their destinations are unavailable", () => {
    const { container, unmount } = render(() => <OutputsNavigation targets={targets} visible={false} />);
    expect(container.querySelector("nav")).toHaveAttribute("hidden");
    unmount();
    const empty = render(() => <OutputsNavigation targets={[]} visible />);
    expect(empty.container.querySelector("nav")).toHaveAttribute("hidden");
  });
  it("can hide and restore the mobile menu without moving or replacing media", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      const { container } = render(() => <>
        <OutputsNavigation targets={targets} visible />
        <audio aria-label="Current song audio" />
      </>);
      const audio = container.querySelector("audio");
      const link = screen.getByRole("link", { name: "Go to Lyrics" });
      link.focus();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("navigation", { name: "Song outputs" })).not.toBeInTheDocument();
      const restore = screen.getByRole("button", { name: "Show output menu" });
      expect(restore).toHaveFocus();
      await userEvent.click(restore);
      expect(screen.getByRole("link", { name: "Go to Lyrics" })).toHaveFocus();
      expect(container.querySelector("audio")).toBe(audio);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([[40, 0], [-40, 0], [0, 32]])("dismisses on committed touch movement (%i, %i), before lift or cancellation", async (dx, dy) => {
    try {
      const { navigation, container, audio } = mobileNavigation();
      pointer(navigation, "pointerdown");
      pointer(navigation, "pointermove", dx, dy);
      expect(navigation).toHaveAttribute("hidden");
      pointer(navigation, "pointercancel", dx, dy);
      expect(navigation).toHaveAttribute("hidden");
      await userEvent.click(screen.getByRole("button", { name: "Show output menu" }));
      expect(navigation).not.toHaveAttribute("hidden");
      expect(container.querySelector("audio")).toBe(audio);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("leaves short, upward, and mouse movements visible", () => {
    try {
      const { navigation } = mobileNavigation();
      for (const [dx, dy, pointerType] of [[12, 0, "touch"], [0, -40, "touch"], [40, 0, "mouse"]] as const) {
        pointer(navigation, "pointerdown", 0, 0, pointerType);
        pointer(navigation, "pointermove", dx, dy, pointerType);
        pointer(navigation, "pointercancel", dx, dy, pointerType);
        expect(navigation).not.toHaveAttribute("hidden");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("accepts a fresh navigation tap after a partial swipe or an immediate restore", async () => {
    try {
      const { navigation, container, audio } = mobileNavigation();
      pointer(navigation, "pointerdown");
      pointer(navigation, "pointermove", 12, 0);
      pointer(navigation, "pointerup", 12, 0);
      await userEvent.click(screen.getByRole("link", { name: "Go to Lyrics" }));
      expect(container.querySelector("#lyrics-output")).toHaveFocus();
      pointer(navigation, "pointerdown");
      pointer(navigation, "pointermove", 40, 0);
      await userEvent.click(screen.getByRole("button", { name: "Show output menu" }));
      await userEvent.click(screen.getByRole("link", { name: "Go to Lyrics" }));
      expect(container.querySelector("#lyrics-output")).toHaveFocus();
      expect(container.querySelector("audio")).toBe(audio);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
