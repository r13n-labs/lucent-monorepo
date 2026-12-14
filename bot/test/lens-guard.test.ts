import { describe, expect, it } from "vitest";

import type { LensConfig } from "../src/shared/stellar/lens/lens-config.js";
import {
  type GuardedRead,
  LensCallError,
  LensGuard,
  LensHashMismatchError,
  LensIncompleteError,
  type LensCrossCheckOutcome,
  type LensFallbackReason,
  type LensObserver,
  type LensReadOutcome,
} from "../src/shared/stellar/lens/lens-guard.js";
import { RpcThrottledError } from "../src/shared/stellar/rpc-throttle.js";

const config: LensConfig = {
  contractId: "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR",
  wasmHash: "0".repeat(64),
  crossCheckIntervalMs: 60_000,
  fallbackCooldownMs: 300_000,
  maxTargets: 8,
};

class Recorder {
  reads: LensReadOutcome[] = [];
  crossChecks: LensCrossCheckOutcome[] = [];
  fallbacks: LensFallbackReason[] = [];
  active: boolean[] = [];
  read(outcome: LensReadOutcome) {
    this.reads.push(outcome);
  }
  crossCheck(outcome: LensCrossCheckOutcome) {
    this.crossChecks.push(outcome);
  }
  fallback(reason: LensFallbackReason) {
    this.fallbacks.push(reason);
  }
  setActive(active: boolean) {
    this.active.push(active);
  }
}

function rig(now = { value: 1_000_000 }) {
  const recorder = new Recorder();
  const observer: LensObserver = {
    read: (outcome) => recorder.read(outcome),
    crossCheck: (outcome) => recorder.crossCheck(outcome),
    fallback: (reason) => recorder.fallback(reason),
    active: (active) => recorder.setActive(active),
  };
  const events: string[] = [];
  const guard = new LensGuard(
    config,
    observer,
    (reason) => events.push(`fallback:${reason}`),
    () => events.push("recovered"),
    () => now.value,
  );
  return { guard, recorder, events, now };
}

function request(overrides: Partial<GuardedRead<number>> = {}): GuardedRead<number> & {
  calls: { direct: number; lens: number; verify: number };
} {
  const calls = { direct: 0, lens: 0, verify: 0 };
  return {
    calls,
    direct: async () => {
      calls.direct += 1;
      return 1;
    },
    lens: async () => {
      calls.lens += 1;
      return 1;
    },
    equal: (lens, direct) => lens === direct,
    verifyHash: async () => {
      calls.verify += 1;
    },
    ...overrides,
  };
}

describe("lens guard", () => {
  it("cross-checks the first read, returning the individual value, and then reads through the lens", async () => {
    const { guard, recorder, now } = rig();
    const first = request();
    expect(await guard.read(first)).toBe(1);
    expect(first.calls).toEqual({ direct: 1, lens: 1, verify: 1 });
    expect(recorder.crossChecks).toEqual(["match"]);
    expect(guard.status().active).toBe(true);

    now.value += 5_000;
    const second = request();
    expect(await guard.read(second)).toBe(1);
    expect(second.calls).toEqual({ direct: 0, lens: 1, verify: 0 });
    expect(recorder.reads).toEqual(["direct", "lens"]);
  });

  it("cross-checks again once the interval has passed", async () => {
    const { guard, recorder, now } = rig();
    await guard.read(request());
    now.value += config.crossCheckIntervalMs;
    const due = request();
    await guard.read(due);
    expect(due.calls).toEqual({ direct: 1, lens: 1, verify: 1 });
    expect(recorder.crossChecks).toEqual(["match", "match"]);
  });

  it("returns the individual value and stops trusting a lens that disagrees twice", async () => {
    const { guard, recorder, events, now } = rig();
    const lying = request({ lens: async () => 2 });
    expect(await guard.read(lying)).toBe(1);
    // It looked again before giving up: two straddled ledgers are not a lie.
    expect(lying.calls.direct).toBe(2);
    expect(recorder.crossChecks).toEqual(["mismatch"]);
    expect(recorder.fallbacks).toEqual(["mismatch"]);
    expect(events).toEqual(["fallback:mismatch"]);
    expect(guard.status().active).toBe(false);
    expect(guard.note()).toMatch(/mismatch.*disagrees with the individual reads/);

    // Cooling down: no lens call at all.
    now.value += 10_000;
    const during = request({ lens: async () => 2 });
    await guard.read(during);
    expect(during.calls).toEqual({ direct: 1, lens: 0, verify: 0 });
    expect(recorder.reads.at(-1)).toBe("direct");
  });

  it("forgives a disagreement that the second look resolves", async () => {
    const { guard, recorder } = rig();
    let looks = 0;
    const settling = request({
      lens: async () => {
        looks += 1;
        return looks === 1 ? 2 : 1;
      },
    });
    await guard.read(settling);
    expect(recorder.crossChecks).toEqual(["match"]);
    expect(recorder.fallbacks).toEqual([]);
  });

  it("recovers after the cooldown with a fresh cross-check and says so", async () => {
    const { guard, events, now } = rig();
    await guard.read(request({ lens: async () => 2 }));
    now.value += config.fallbackCooldownMs;
    const back = request();
    await guard.read(back);
    expect(back.calls).toEqual({ direct: 1, lens: 1, verify: 1 });
    expect(guard.status().active).toBe(true);
    expect(guard.note()).toBeNull();
    expect(events).toEqual(["fallback:mismatch", "recovered"]);
  });

  it("falls back, with a reason, when the lens call fails, and never silently", async () => {
    const { guard, recorder, now } = rig();
    await guard.read(request());
    now.value += 5_000;
    const broken = request({
      lens: async () => {
        throw new LensCallError(
          "lens liquidation_view simulation failed: Error(Budget, ExceededLimit)",
        );
      },
    });
    expect(await guard.read(broken)).toBe(1);
    expect(broken.calls.direct).toBe(1);
    expect(recorder.fallbacks).toEqual(["call_failed"]);
    expect(recorder.reads.at(-1)).toBe("fallback");
    expect(guard.note()).toMatch(/call_failed.*ExceededLimit/);
    expect(guard.status().directUntil).not.toBeNull();
  });

  it("treats a different Wasm hash as a fallback and verifies it again before the next try", async () => {
    const { guard, recorder, now } = rig();
    const mismatched = request({
      verifyHash: async () => {
        throw new LensHashMismatchError("lens Wasm hash aa does not match the pinned bb");
      },
    });
    expect(await guard.read(mismatched)).toBe(1);
    expect(mismatched.calls.lens).toBe(0);
    expect(recorder.fallbacks).toEqual(["hash_mismatch"]);
    now.value += config.fallbackCooldownMs;
    const later = request();
    await guard.read(later);
    expect(later.calls.verify).toBeGreaterThan(0);
  });

  it("costs one cycle, not a cooldown, when the lens answer is merely incomplete", async () => {
    const { guard, recorder, now } = rig();
    await guard.read(request());
    now.value += 5_000;
    const incomplete = request({
      lens: async () => {
        throw new LensIncompleteError("walk cut short");
      },
    });
    await guard.read(incomplete);
    expect(recorder.fallbacks).toEqual(["incomplete"]);
    expect(guard.status().directUntil).toBeNull();
    now.value += 5_000;
    const next = request();
    await guard.read(next);
    expect(next.calls.lens).toBe(1);
  });

  it("does not blame the lens for an RPC that is throttled or down", async () => {
    const { guard, recorder, now } = rig();
    await guard.read(request());
    now.value += 5_000;
    const throttled = request({
      lens: async () => {
        throw new RpcThrottledError(false, 1_000_000, false);
      },
    });
    await expect(guard.read(throttled)).rejects.toBeInstanceOf(RpcThrottledError);
    expect(throttled.calls.direct).toBe(0);
    expect(recorder.fallbacks).toEqual([]);
    expect(guard.status().active).toBe(true);
  });

  it("does not blame the lens when the individual reads fail", async () => {
    const { guard, recorder } = rig();
    const failing = request({
      direct: async () => {
        throw new Error("branch manager risk_parameters failed");
      },
    });
    await expect(guard.read(failing)).rejects.toThrow("risk_parameters");
    expect(recorder.fallbacks).toEqual([]);
    expect(recorder.crossChecks).toEqual([]);
  });

  it("keeps the individual value when only the lens fails during a cross-check", async () => {
    const { guard, recorder } = rig();
    const value = await guard.read(
      request({
        lens: async () => {
          throw new LensCallError("lens liquidation_view simulation failed: trapped");
        },
      }),
    );
    expect(value).toBe(1);
    expect(recorder.crossChecks).toEqual(["lens_error"]);
    expect(recorder.fallbacks).toEqual(["call_failed"]);
  });
});
