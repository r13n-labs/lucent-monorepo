import { describe, expect, it } from "vitest";

import { parseToken } from "./format.ts";
import {
  annualInterestCost,
  collateralRatio,
  debtCapUsage,
  liquidationPrice,
  maxBorrowableIncrease,
  maxWithdrawableCollateral,
  mulDivFloor,
  riskBand,
  spendableXlm,
  usdValue,
} from "./math.ts";
import { FEE_BUFFER, RATE_SCALE, STELLAR_BASE_RESERVE, TOKEN_UNIT } from "./precision.ts";

describe("integer protocol math", () => {
  it("keeps 7-decimal token units as integers", () => {
    expect(TOKEN_UNIT).toBe(10_000_000n);
    expect(parseToken("1")).toBe(TOKEN_UNIT);
  });

  it("treats equal-value collateral and debt as 100% CR", () => {
    const cr = collateralRatio(TOKEN_UNIT, TOKEN_UNIT, RATE_SCALE);
    expect(cr).toBe(RATE_SCALE);
  });

  it("uses MCR as the liquidation price when collateral and debt are one unit", () => {
    const mcr = 110_000_000_000_000n;
    expect(liquidationPrice(TOKEN_UNIT, TOKEN_UNIT, mcr)).toBe(mcr);
  });

  it("reports a full debt cap as 100%", () => {
    expect(debtCapUsage(TOKEN_UNIT, TOKEN_UNIT)).toBe(RATE_SCALE);
  });

  it("costs 5% of debt at a 5% annual rate", () => {
    const fivePercent = RATE_SCALE / 20n;
    expect(annualInterestCost(100n * TOKEN_UNIT, fivePercent)).toBe(5n * TOKEN_UNIT);
  });

  it("values one XLM at a $1 price feed price as one PRICE_SCALE dollar", () => {
    expect(usdValue(TOKEN_UNIT, RATE_SCALE)).toBe(RATE_SCALE);
  });

  it("holds back the Stellar minimum plus the fee buffer", () => {
    const balance = 10n * TOKEN_UNIT;
    expect(spendableXlm(balance, 0)).toBe(
      balance - 2n * STELLAR_BASE_RESERVE - FEE_BUFFER,
    );
  });

  it("classifies CR at MCR as near liquidation", () => {
    const mcr = 110_000_000_000_000n;
    const ccr = 150_000_000_000_000n;
    expect(riskBand(mcr, mcr, ccr)).toBe("Near liquidation");
    expect(riskBand(ccr, mcr, ccr)).toBe("Safer");
  });

  it("never uses floating point in mulDivFloor", () => {
    expect(mulDivFloor(10n, 3n, 2n)).toBe(15n);
  });

  it("caps withdrawable collateral so CR stays at or above MCR", () => {
    const mcr = 110_000_000_000_000n; // 110%
    const price = RATE_SCALE; // $1
    const debt = 100n * TOKEN_UNIT;
    const collateral = 200n * TOKEN_UNIT;
    // min coll for 110% at $1 = 110 token units
    expect(maxWithdrawableCollateral(collateral, debt, price, mcr)).toBe(90n * TOKEN_UNIT);
    expect(maxWithdrawableCollateral(collateral, 0n, price, mcr)).toBe(collateral);
  });

  it("caps borrowable increase so CR stays at or above MCR", () => {
    const mcr = 110_000_000_000_000n;
    const price = RATE_SCALE;
    const collateral = 220n * TOKEN_UNIT;
    const debt = 100n * TOKEN_UNIT;
    // max debt = 220 / 1.1 = 200; room to borrow = 100
    expect(maxBorrowableIncrease(collateral, debt, price, mcr)).toBe(100n * TOKEN_UNIT);
  });
});
