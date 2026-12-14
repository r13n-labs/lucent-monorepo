import { describe, expect, it, vi } from "vitest";

import {
  U32_MAX,
  RedemptionResourceError,
  checkRedemptionResources,
  redemptionBatchLimit,
  withRedemptionBatch,
} from "../src/redemption/domain/batching.js";

describe("redemption batch sizing", () => {
  it("halves resource failures and returns only a successfully simulated batch", async () => {
    const prepare = vi.fn(async (iterations: number) => {
      if (iterations > 6) checkRedemptionResources("HostError: Error(Budget, ExceededLimit)");
      return iterations;
    });
    expect(await withRedemptionBatch(25, prepare)).toBe(6);
    expect(prepare.mock.calls).toEqual([[25], [12], [6]]);
    expect(redemptionBatchLimit(U32_MAX)).toBe(U32_MAX);
    expect(redemptionBatchLimit(25, 2)).toBe(1);
  });

  it("stops on a one-trove failure or any non-resource error", async () => {
    const resource = vi.fn(async () => {
      throw new RedemptionResourceError("RESOURCE_LIMIT_EXCEEDED");
    });
    await expect(withRedemptionBatch(3, resource)).rejects.toThrow("RESOURCE_LIMIT_EXCEEDED");
    expect(resource.mock.calls).toHaveLength(2);
    const auth = vi.fn(async () => {
      throw new Error("RPC read failed: RESOURCE_LIMIT_EXCEEDED");
    });
    await expect(withRedemptionBatch(25, auth)).rejects.toThrow("RPC read failed");
    expect(auth).toHaveBeenCalledTimes(1);
    for (const invalid of [0, -1, 1.5, Infinity, U32_MAX + 1])
      expect(() => redemptionBatchLimit(invalid)).toThrow();
  });
});
