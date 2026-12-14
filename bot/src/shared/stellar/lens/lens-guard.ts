import { createHash } from "node:crypto";

import { isRpcEndpointFailure } from "../rpc-failure.js";
import { LensDecodeError, LensFieldError } from "./lens-codec.js";
import type { LensConfig } from "./lens-config.js";

/** Why a keeper stopped trusting the lens; a closed set, also used as a metric label. */
export type LensFallbackReason = "hash_mismatch" | "call_failed" | "incomplete" | "mismatch";

export type LensCrossCheckOutcome = "match" | "mismatch" | "lens_error";

export type LensReadOutcome = "lens" | "direct" | "fallback";

/** The counters a guard reports to; implemented by Prometheus in production. */
export interface LensObserver {
  read(outcome: LensReadOutcome): void;
  crossCheck(outcome: LensCrossCheckOutcome): void;
  fallback(reason: LensFallbackReason): void;
  /** Whether the keeper currently reads through the lens. */
  active(active: boolean): void;
}

export type LensStatus = {
  configured: boolean;
  /** Reading through the lens right now (verified, cross-checked, not cooling down). */
  active: boolean;
  /** The last fallback's reason and detail, until the lens is trusted again. */
  lastFallback: { reason: LensFallbackReason; detail: string; at: string } | null;
  /** When individual reads are used until, while cooling down. */
  directUntil: string | null;
  lastCrossCheckAt: string | null;
};

/** The lens answered, but not completely (for example a walk cut short); not a lens fault. */
export class LensIncompleteError extends Error {}

/** The lens simulation itself failed (a budget overrun, a wrong contract, a host error). */
export class LensCallError extends Error {}

/** The deployed lens Wasm is not the pinned one. */
export class LensHashMismatchError extends Error {}

/** The lens and the individual reads disagreed on two consecutive attempts. */
export class LensMismatchError extends Error {}

export type GuardedRead<T> = {
  /** The reads that must never be replaced: the protocol contracts, one call at a time. */
  direct: () => Promise<T>;
  /** The same view from one lens simulation. */
  lens: () => Promise<T>;
  /** Whether two views agree on everything a decision could depend on. */
  equal: (lens: T, direct: T) => boolean;
  /** Reads the deployed lens Wasm and compares its hash with the pin; throws if it differs. */
  verifyHash: () => Promise<void>;
};

const CROSS_CHECK_ATTEMPTS = 2;

/**
 * The state machine behind every lens-backed monitoring read.
 *
 * - The first lens read, and every `crossCheckIntervalMs` after it, runs the lens AND the individual
 *   reads and compares them. The individual reads are what is returned, so a lens that is wrong
 *   (or malicious) is never believed on a check cycle; if the two disagree twice in a row the
 *   keeper switches to individual reads, raises the incident and does not retry for the cooldown.
 * - A lens call that fails (a failed sub-read, a malformed result, a simulation error, a different
 *   Wasm hash) is never silent: the keeper reads individually for this cycle and for the cooldown,
 *   with a metric and a status the readiness note shows.
 * - RPC endpoint failures (transport, HTTP status, throttling) are not lens failures: individual reads would meet the same RPC, so
 *   the error propagates exactly as it would without the lens.
 *
 * The guard only ever decides how a MONITORING view is produced. Nothing that signs reads through it.
 */
export class LensGuard {
  #directUntil = 0;
  #lastCrossCheck: number | null = null;
  #hashVerified = false;
  #lastFallback: LensStatus["lastFallback"] = null;
  #active = false;

  constructor(
    private readonly config: LensConfig,
    private readonly observer: LensObserver,
    private readonly onFallback: (reason: LensFallbackReason, detail: string) => void = () => {},
    private readonly onRecovered: () => void = () => {},
    private readonly clock: () => number = Date.now,
  ) {
    observer.active(false);
  }

  status(): LensStatus {
    const now = this.clock();
    return {
      configured: true,
      active: this.#active,
      lastFallback: this.#lastFallback,
      directUntil: this.#directUntil > now ? new Date(this.#directUntil).toISOString() : null,
      lastCrossCheckAt:
        this.#lastCrossCheck === null ? null : new Date(this.#lastCrossCheck).toISOString(),
    };
  }

  /** A human-readable, non-blocking note for readiness output; null while all is well. */
  note(): string | null {
    const status = this.status();
    if (status.active) return null;
    if (status.lastFallback) {
      const until = status.directUntil ? ` until ${status.directUntil}` : "";
      return `lens reads are off, using individual reads${until}: ${status.lastFallback.reason} (${status.lastFallback.detail})`;
    }
    return "lens configured but not yet verified; using individual reads";
  }

  async read<T>(request: GuardedRead<T>): Promise<T> {
    const now = this.clock();
    if (now < this.#directUntil) {
      this.observer.read("direct");
      return request.direct();
    }
    if (
      this.#lastCrossCheck === null ||
      now - this.#lastCrossCheck >= this.config.crossCheckIntervalMs
    ) {
      // The check verifies the Wasm hash itself.
      return this.#crossChecked(request, now);
    }
    // Only the lens side is guarded below: an error of the individual reads is not the lens's fault
    // and propagates exactly as it would without a lens.
    let value: T;
    try {
      if (!this.#hashVerified) {
        await request.verifyHash();
        this.#hashVerified = true;
      }
      value = await request.lens();
    } catch (error) {
      return this.#fallBack(error, request);
    }
    this.#trusted();
    this.observer.read("lens");
    return value;
  }

  async #crossChecked<T>(request: GuardedRead<T>, now: number): Promise<T> {
    for (let attempt = 1; attempt <= CROSS_CHECK_ATTEMPTS; attempt += 1) {
      const direct = await request.direct();
      let lens: T;
      try {
        // The pin is re-verified at every check: cheap, and it keeps the hash load-bearing.
        if (attempt === 1) {
          await request.verifyHash();
          this.#hashVerified = true;
        }
        lens = await request.lens();
      } catch (error) {
        this.observer.crossCheck("lens_error");
        // The authoritative reads succeeded, so this cycle has its value; the lens is the problem.
        if (!isRpcEndpointFailure(error)) this.#markFallback(error);
        this.observer.read("fallback");
        return direct;
      }
      if (request.equal(lens, direct)) {
        this.#lastCrossCheck = now;
        this.observer.crossCheck("match");
        this.#trusted();
        this.observer.read("direct");
        return direct;
      }
      // Two reads a moment apart can straddle a ledger: look again once before distrusting.
      if (attempt === CROSS_CHECK_ATTEMPTS) {
        this.observer.crossCheck("mismatch");
        this.#markFallback(
          new LensMismatchError("lens view disagrees with the individual reads twice in a row"),
        );
        this.observer.read("fallback");
        return direct;
      }
    }
    throw new Error("unreachable");
  }

  async #fallBack<T>(error: unknown, request: GuardedRead<T>): Promise<T> {
    if (isRpcEndpointFailure(error)) throw error;
    this.observer.read("fallback");
    this.#markFallback(error);
    return request.direct();
  }

  #trusted(): void {
    if (this.#active) return;
    this.#active = true;
    this.#lastFallback = null;
    this.observer.active(true);
    this.onRecovered();
  }

  #markFallback(error: unknown): void {
    const reason = classify(error);
    const detail = error instanceof Error ? error.message : String(error);
    // An incomplete answer (a walk the lens cut short) costs one cycle, not a cooldown.
    if (reason !== "incomplete") {
      // The fault may have been the contract itself: verify its hash again before the next try.
      this.#hashVerified = false;
      this.#directUntil = this.clock() + this.config.fallbackCooldownMs;
      this.#lastCrossCheck = null;
      this.#active = false;
      this.observer.active(false);
    }
    this.#lastFallback = { reason, detail, at: new Date(this.clock()).toISOString() };
    this.observer.fallback(reason);
    this.onFallback(reason, detail);
  }
}

function classify(error: unknown): LensFallbackReason {
  if (error instanceof LensHashMismatchError) return "hash_mismatch";
  if (error instanceof LensMismatchError) return "mismatch";
  if (error instanceof LensIncompleteError) return "incomplete";
  if (error instanceof LensFieldError || error instanceof LensDecodeError) return "call_failed";
  return "call_failed";
}

/** SHA-256 of the deployed lens Wasm against the pin; the same check the protocol contracts get. */
export function assertLensWasmHash(wasm: Uint8Array, expectedHash: string): void {
  const actual = createHash("sha256").update(wasm).digest("hex");
  if (actual !== expectedHash) {
    throw new LensHashMismatchError(
      `lens Wasm hash ${actual} does not match the pinned ${expectedHash}`,
    );
  }
}
