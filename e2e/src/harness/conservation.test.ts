import { describe, expect, it } from "vitest";
import {
  expectedActivePlusDefaultAfter,
  expectedLiquidatedCollateral,
  expectedLiquidatedDebt,
  expectedOffsettableDebt,
} from "./conservation.js";

describe("expectedActivePlusDefaultAfter", () => {
  it("offset=0 with pending already in active.debt(): after === before", () => {
    // Native redistribution_liquidation_preserves_total_debt_after_interest_accrues
    // (liquidation_parity.rs:606): pending > 0 is already inside activeBefore.
    const activeBefore = 1_050n;
    const defaultBefore = 0n;
    const pendingInterest = 50n;
    expect(pendingInterest).toBeGreaterThan(0n);
    expect(
      expectedActivePlusDefaultAfter({
        activeBefore,
        defaultBefore,
        debtOffset: 0n,
      }),
    ).toBe(activeBefore + defaultBefore);
  });

  it("offset>0 with pending already in active.debt(): after === before - offset", () => {
    const activeBefore = 2_000n;
    const defaultBefore = 100n;
    const debtOffset = 150n;
    const pendingInterest = 40n;
    expect(pendingInterest).toBeGreaterThan(0n);
    expect(
      expectedActivePlusDefaultAfter({
        activeBefore,
        defaultBefore,
        debtOffset,
      }),
    ).toBe(activeBefore + defaultBefore - debtOffset);
  });

  it("must not add pendingInterest on top of ActivePool.debt()", () => {
    const activeBefore = 2_000n;
    const defaultBefore = 100n;
    const debtOffset = 150n;
    const pendingInterest = 40n;
    const native = expectedActivePlusDefaultAfter({
      activeBefore,
      defaultBefore,
      debtOffset,
    });
    const doubleCounted =
      activeBefore + defaultBefore + pendingInterest - debtOffset;
    expect(native).not.toBe(doubleCounted);
    expect(native).toBe(activeBefore + defaultBefore - debtOffset);
  });
});

describe("lot conservation", () => {
  it("debt parts sum to entire debt", () => {
    expect(
      expectedLiquidatedDebt({ debtOffset: 500n, debtRedistributed: 520n }),
    ).toBe(1_020n);
  });

  it("collateral parts sum to entire collateral", () => {
    expect(
      expectedLiquidatedCollateral({
        collateralToSp: 8n,
        collateralRedistributed: 3n,
        borrowerSurplus: 1n,
        liquidatorCompensation: 1n,
      }),
    ).toBe(13n);
  });

  it("offsettable debt never includes the reserve", () => {
    expect(
      expectedOffsettableDebt({
        deposits: 150n,
        reserve: 1n,
        entireDebt: 1_000n,
      }),
    ).toBe(149n);
    expect(
      expectedOffsettableDebt({
        deposits: 150n,
        reserve: 1n,
        entireDebt: 100n,
      }),
    ).toBe(100n);
  });
});
