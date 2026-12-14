import { describe, expect, it } from "vitest";

import { formatStarUsd, formatToken, formatUsd } from "./format.ts";
import { PRICE_SCALE, TOKEN_UNIT } from "./precision.ts";
import {
  formatRedemptionPreview,
  formatRedemptionQuotePrice,
  redemptionRefund,
  parseRedemptionResult,
} from "./redemption-preview.ts";

describe("formatRedemptionPreview", () => {
  it("formats requested, burned, refunded, received, and fee as tokens", () => {
    const requested = 20n * TOKEN_UNIT;
    const redeemed = 15n * TOKEN_UNIT;
    const collateralSent = 3n * TOKEN_UNIT;
    const collateralFee = TOKEN_UNIT / 2n;
    const raw = {
      requested_debt: requested,
      redeemed_debt: redeemed,
      collateral_sent: collateralSent,
      collateral_fee: collateralFee,
    };
    const amounts = parseRedemptionResult(raw);
    const lines = formatRedemptionPreview(raw);
    const byLabel = Object.fromEntries(lines.map((line) => [line.label, line.value]));
    expect(byLabel.Requested).toBe(`${formatStarUsd(amounts.requested)} starUSD`);
    expect(byLabel.Burned).toBe(`${formatStarUsd(amounts.redeemed)} starUSD`);
    expect(byLabel.Refunded).toBe(`${formatStarUsd(redemptionRefund(amounts))} starUSD`);
    expect(byLabel["XLM received"]).toBe(`${formatToken(amounts.collateralSent)} XLM`);
    expect(byLabel.Fee).toBe(`${formatToken(amounts.collateralFee)} XLM`);
    expect(byLabel.Burned).not.toBe(String(redeemed));
    expect(byLabel.Refunded).not.toBe(String(requested - redeemed));
  });

  it("formats the quoted XLM price with PRICE_SCALE USD decimals, not token decimals", () => {
    const price = PRICE_SCALE / 5n;
    const displayed = formatRedemptionQuotePrice(price);
    expect(displayed).toBe(`${formatUsd(price)} USD / XLM`);
    expect(displayed).not.toBe(formatToken(price));
    expect(displayed.includes(formatToken(price))).toBe(false);
  });
});
