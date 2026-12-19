import "@testing-library/jest-dom/vitest";
import { cleanup } from "@solidjs/testing-library";
import { afterEach } from "vitest";

// jsdom does not implement media loading; individual playback tests supply
// their own media state and events.
Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, writable: true, value: () => {} });

afterEach(cleanup);
