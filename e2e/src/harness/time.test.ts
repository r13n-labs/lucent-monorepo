import { describe, expect, it } from "vitest";
import {
  LedgerTimeDidNotAdvanceError,
  advanceAndAssertLedgerTime,
  assertLedgerAdvanced,
  waitForLedgerTimestampAdvance,
  type LedgerClock,
} from "./time.js";

function clockFrom(timestamps: number[]): LedgerClock {
  const remaining = [...timestamps];
  return {
    async readTimestamp() {
      const next = remaining.shift();
      if (next === undefined) {
        throw new Error("clock exhausted");
      }
      return next;
    },
    async requestAdvance() {
      // no-op: sequence is pre-scripted
    },
    async waitUntil() {
      const next = remaining.shift();
      if (next === undefined) {
        throw new Error("clock exhausted");
      }
      return next;
    },
  };
}

describe("ledger time advance", () => {
  it("fails when the reread timestamp did not advance", async () => {
    await expect(
      advanceAndAssertLedgerTime(86_400, clockFrom([1_000_000, 1_000_000])),
    ).rejects.toBeInstanceOf(LedgerTimeDidNotAdvanceError);
  });

  it("fails when time moves but not by the requested amount", async () => {
    await expect(
      advanceAndAssertLedgerTime(86_400, clockFrom([1_000_000, 1_000_010])),
    ).rejects.toThrow(/did not advance/);
  });

  it("succeeds when the reread timestamp reaches the target", async () => {
    const result = await advanceAndAssertLedgerTime(
      86_400,
      clockFrom([1_000_000, 1_086_400]),
    );
    expect(result).toEqual({ before: 1_000_000, after: 1_086_400 });
  });

  it("assertLedgerAdvanced is unconditional", () => {
    expect(() =>
      assertLedgerAdvanced({
        before: 10,
        after: 10,
        requestedSeconds: 1,
      }),
    ).toThrow(LedgerTimeDidNotAdvanceError);
  });
});

describe("waitForLedgerTimestampAdvance", () => {
  it("waits for close time to advance", async () => {
    const timestamps = [100, 100, 100, 101];
    let sleeps = 0;
    const result = await waitForLedgerTimestampAdvance({
      readTimestamp: async () => timestamps.shift() ?? 101,
      sleep: async () => {
        sleeps += 1;
      },
      pollMs: 1,
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ before: 100, after: 101 });
    expect(sleeps).toBe(3);
  });
});
