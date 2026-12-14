import { describe, expect, it } from "vitest";

import { redemptionCompatibility } from "../src/redemption/stellar/supported-deployments.js";
import { SUPPORTED_CONTRACTS } from "../src/shared/stellar/supported-contracts.js";

describe("redemption deployment compatibility", () => {
  it.each(["a326aa497d7578ca54ac639895daf32c1f23bf7d", "00".repeat(20), null])(
    "rejects retired or unknown source %s",
    (source) => {
      expect(() => redemptionCompatibility(source)).toThrow(/unsupported Lucent source/);
    },
  );

  it("selects the exact new pins only for the reviewed Reflector source commit", () => {
    const current = redemptionCompatibility("5af12d1a45b538f63cda9df142c8234e327876f1");
    expect(current.registryVersion).toBe(11);
    expect(current.contracts.collateralRegistry.hashes).toEqual([
      "31be7ee1834943db5a0d45ba4cff321f049e8da16420f2ba24c3829d8150f2f4",
    ]);
    expect(current.contracts.priceFeed.hashes).toContain(SUPPORTED_CONTRACTS.priceFeed.hashes[0]);
  });
});
