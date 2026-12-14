import { describe, expect, it } from "vitest";

import type { RedemptionResolutionInput } from "../src/redemption/ports/redemption-executor.js";
import { classifyAbsentRedemption } from "../src/redemption/stellar/redemption-executor.js";

const submitted: RedemptionResolutionInput = {
  state: "Submitted",
  transactionHash: "hash",
  sourceAccount: "source",
  sourceSequence: 10n,
  maxTime: 100n,
};

describe("redemption transaction recovery", () => {
  it("continues polling before the transaction expires", () => {
    expect(classifyAbsentRedemption(submitted, 100n, null)).toEqual({ status: "pending" });
  });

  it("fails closed when recovery metadata is incomplete", () => {
    expect(classifyAbsentRedemption({ ...submitted, maxTime: null }, 101n, null)).toEqual({
      status: "ambiguous",
      reason: "attempt has no persisted expiration time",
    });
  });

  it("terminates when the transaction expired without consuming its sequence", () => {
    expect(classifyAbsentRedemption(submitted, 101n, 9n)).toEqual({
      status: "expired-unobserved",
    });
  });

  it("remains fail-closed when the source sequence advanced after expiry", () => {
    expect(classifyAbsentRedemption(submitted, 101n, 10n)).toEqual({
      status: "ambiguous",
      reason: "transaction is absent after expiry but the source sequence advanced",
    });
  });

  it("terminates a signed transaction that expired before sending", () => {
    expect(classifyAbsentRedemption({ ...submitted, state: "Signed" }, 101n, null)).toEqual({
      status: "expired-unobserved",
    });
  });
});
