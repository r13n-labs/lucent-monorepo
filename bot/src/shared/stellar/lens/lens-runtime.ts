import type { LensConfig } from "./lens-config.js";
import type { LensFallbackReason, LensObserver } from "./lens-guard.js";

/**
 * What a reader needs to read through the lens: its configuration, where its counters go, and the
 * entry points that turn a fallback into an alert and its recovery into a resolved one.
 */
export type LensRuntime = {
  config: LensConfig;
  observer: LensObserver;
  onFallback?: (scope: string, reason: LensFallbackReason, detail: string) => void;
  onRecovered?: (scope: string) => void;
  /** Time source of the guard's cross-check schedule and cooldown; tests drive it by hand. */
  clock?: () => number;
};
