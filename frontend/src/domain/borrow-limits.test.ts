import { describe, expect, it } from "vitest";
import { borrowFee, maxBorrow, maxWithdrawal } from "./borrow-limits.ts";
import { RATE_SCALE as scale, TOKEN_UNIT as unit } from "./precision.ts";
import { UNCAPPED_UPFRONT_FEE as uncapped } from "./upfront-fee.ts";

const rate = scale / 20n;
const terms = {
  principal: 1_000n * unit,
  recordedDebt: 1_000n * unit,
  weightedDebt: 1_000n * unit * rate,
  weightedBatchFee: 0n,
  feePeriod: 604800n,
};
const market = {
  borrowTerms: terms, debtCap: 5_000n * unit, totalDebt: 1_010n * unit,
  price: scale, mcr: 132n * scale / 100n, ccr: 150n * scale / 100n,
  batchBuffer: scale / 20n, vaultCollateral: 2_500n * unit,
};
const vault = {
  annualInterestRate: rate, entireDebt: 500n * unit, annualManagementFee: 0n,
  accruedForRate: 0n, redistributedDebt: 0n, batchManager: null,
};

describe("fee-aware principal limits", () => {
  it("reserves the projected fee even with an empty cap and respects token precision", () => {
    const amount = maxBorrow(market, 1320n * unit, rate, uncapped)!;
    expect(amount).toBeLessThan(1_000n * unit);
    expect(amount + borrowFee(terms, amount, rate)).toBeLessThanOrEqual(1_000n * unit);
    expect(amount + 1n + borrowFee(terms, amount + 1n, rate)).toBeGreaterThan(1_000n * unit);
    expect(maxBorrow(market, 1320n * unit, rate, unit * 10n)).toBe(amount);
  });

  it("counts only principal against the cap and honors a lower signed fee limit", () => {
    const capped = { ...market, debtCap: terms.principal + 5n * unit };
    expect(maxBorrow(capped, 1200n * unit, rate, uncapped, vault)).toBe(5n * unit);
    expect(maxBorrow(capped, 1200n * unit, rate, 0n, vault)).toBe(0n);
    expect(maxBorrow({ ...market, borrowTerms: null }, 1200n * unit, rate, uncapped)).toBeNull();
  });

  it("applies the additional batch buffer to borrowing and withdrawals", () => {
    const managed = { ...vault, batchManager: "batch" };
    const collateral = 680n * unit;
    expect(maxBorrow(market, collateral, rate, uncapped, vault)).toBeGreaterThan(0n);
    expect(maxBorrow(market, collateral, rate, uncapped, managed)).toBe(0n);
    expect(maxWithdrawal(market, collateral, vault)).toBeGreaterThan(0n);
    expect(maxWithdrawal(market, collateral, managed)).toBe(0n);
  });

  it("prevents a max action from pushing the branch through its critical ratio", () => {
    const stressed = { ...market, vaultCollateral: 1515n * unit };
    expect(maxBorrow(stressed, 1000n * unit, rate, uncapped, vault)).toBe(0n);
    expect(maxWithdrawal(stressed, 1000n * unit, vault)).toBe(0n);
  });

  it("prices the new borrow at the post-change pool rate rather than the individual rate", () => {
    // 1,000 at 5% plus 1,000 at 3% gives a 4% average.
    const amount = 1_000n * unit;
    const fee = borrowFee(terms, amount, 3n * scale / 100n);
    expect(fee).toBe((amount * 4n * 7n + 36499n) / 36500n);
    expect(borrowFee(terms, amount, rate, { ...vault, accruedForRate: unit })).toBeGreaterThan(
      borrowFee(terms, amount, rate, vault),
    );
  });
});
