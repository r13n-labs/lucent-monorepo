import { describe, expect, it } from "vitest";
import {
  assertSnapshotUnchanged,
  type ProtocolSnapshot,
} from "./snapshot.js";

function snap(overrides: Partial<ProtocolSnapshot> = {}): ProtocolSnapshot {
  return {
    callerStar: 1n,
    callerColl: 2n,
    activePoolColl: 0n,
    activePoolDebt: 0n,
    defaultPoolColl: 3n,
    defaultPoolDebt: 4n,
    spTotal: 5n,
    spYield: 0n,
    pendingInterest: 6n,
    ...overrides,
  };
}

describe("protocol snapshot equality", () => {
  it("passes when tracked fields are identical", () => {
    expect(() => assertSnapshotUnchanged(snap(), snap(), "ok")).not.toThrow();
  });

  it("fails when a tracked field changes", () => {
    expect(() =>
      assertSnapshotUnchanged(snap(), snap({ callerStar: 99n }), "star"),
    ).toThrow(/callerStar changed/);
  });

  it("fails when ActivePool debt or SP yield changes", () => {
    expect(() =>
      assertSnapshotUnchanged(snap(), snap({ activePoolDebt: 8n }), "ap"),
    ).toThrow(/activePoolDebt changed/);
    expect(() =>
      assertSnapshotUnchanged(snap(), snap({ spYield: 7n }), "yield"),
    ).toThrow(/spYield changed/);
  });
});
