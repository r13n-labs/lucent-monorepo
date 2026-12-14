import { describe, expect, it } from "vitest";

import {
  formatPercent,
  formatStarUsd,
  formatToken,
  formatUsd,
  parseToken,
  percentFromInput,
} from "./format.ts";
import { RATE_SCALE, TOKEN_UNIT } from "./precision.ts";

describe("token and rate formatters", () => {
  it("formats one whole starUSD from 7-decimal base units", () => {
    expect(formatToken(TOKEN_UNIT)).toBe("1");
    expect(formatStarUsd(TOKEN_UNIT)).toBe("1.00");
  });

  it("round-trips a fractional token amount", () => {
    const amount = parseToken("12.5");
    expect(amount).toBe(12n * TOKEN_UNIT + TOKEN_UNIT / 2n);
    expect(formatToken(amount)).toBe("12.5");
    expect(formatStarUsd(amount)).toBe("12.50");
  });

  it("rounds starUSD human display to two decimals", () => {
    // 100.0959598 starUSD in 7-decimal base units
    const amount = 1_000_959_598n;
    expect(formatStarUsd(amount)).toBe("100.10");
  });

  it("formats a 5% RATE_SCALE rate as 5 percent", () => {
    expect(formatPercent(RATE_SCALE / 20n)).toBe("5");
    expect(percentFromInput("5")).toBe(RATE_SCALE / 20n);
  });

  it("caps percent display at two fractional digits", () => {
    // 299.7123...% should render as 299.71
    const ratio = (2997123n * RATE_SCALE) / (100n * 10000n);
    expect(formatPercent(ratio)).toBe("299.71");
  });

  it("formats USD amounts with two decimals", () => {
    expect(formatUsd(RATE_SCALE)).toBe("1.00");
    expect(formatUsd(RATE_SCALE / 5n)).toBe("0.20");
  });
});
