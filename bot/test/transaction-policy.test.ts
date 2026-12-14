import { describe, expect, it } from "vitest";

import {
  FeeCapExceededError,
  assertFeeCap,
  chooseInclusionFee,
} from "../src/shared/domain/transaction-policy.js";

describe("transaction fee policy", () => {
  const policy = {
    minimumInclusionFee: 100n,
    percentile: "p50" as const,
    multiplierBps: 12_000n,
    flatIncrement: 5n,
    maximumTransactionFee: 1_000n,
  };

  it("uses the greater of the configured minimum and live percentile", () => {
    expect(chooseInclusionFee(policy, 90n)).toBe(125n);
    expect(chooseInclusionFee(policy, 201n)).toBe(247n);
  });

  it("rejects total fees above the hard cap", () => {
    expect(() => assertFeeCap(1_001n, 1_000n)).toThrow(FeeCapExceededError);
    expect(() => assertFeeCap(1_000n, 1_000n)).not.toThrow();
  });
});
