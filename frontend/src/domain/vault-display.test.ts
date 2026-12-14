import { describe, expect, it } from "vitest";

import { formatToken, formatUsd } from "./format.ts";
import { liquidationPrice } from "./math.ts";
import { TOKEN_UNIT } from "./precision.ts";
import { vaultSummaryMetrics, type VaultDisplayFields } from "./vault-display.ts";

const vault: VaultDisplayFields = {
  owner: "GTEST",
  entireCollateral: TOKEN_UNIT,
  entireDebt: TOKEN_UNIT,
  annualInterestRate: 0n,
  accruedInterest: 0n,
  accruedBatchFee: 0n,
  redistributedCollateral: 0n,
  redistributedDebt: 0n,
  lastUpdate: 0n,
  lastRateChange: 0n,
  batchManager: null,
};

describe("vaultSummaryMetrics", () => {
  it("formats liquidation price with PRICE_SCALE USD decimals, not token decimals", () => {
    const mcr = 110_000_000_000_000n;
    const price = 100_000_000_000_000n;
    const liqPrice = liquidationPrice(
      vault.entireCollateral,
      vault.entireDebt,
      mcr,
    );
    const metrics = vaultSummaryMetrics(vault, price, mcr);
    const displayed = metrics.find((metric) => metric.label === "Liquidation price");
    expect(displayed?.value).toBe(`${formatUsd(liqPrice)} USD / XLM`);
    expect(displayed?.value).not.toBe(formatToken(liqPrice));
    expect(displayed?.value.includes(formatToken(liqPrice))).toBe(false);
  });
});
