import { describe, expect, it } from "vitest";

import {
  type RedemptionPolicyConfig,
  evaluateRedemptionPolicy,
} from "../src/redemption/domain/policy.js";
import { RATE_SCALE, routeRedemption } from "../src/redemption/domain/routing.js";
import type { RedemptionSnapshot } from "../src/redemption/ports/redemption-reader.js";

const nativeSac = "CDLZFC3SYJYD4B5QQTRVZL67A64Q3AOCD4J45HLE43GJ3OQHQ7F43I2B";

function snapshot(overrides: Partial<RedemptionSnapshot> = {}): RedemptionSnapshot {
  const amount = 10_000_000n;
  const branch = {
    id: "xlm",
    token: nativeSac,
    active: true,
    redeemable: true,
    totalDebt: 1_000_000_000n,
    unbackedDebt: 1_000_000_000n,
    price: RATE_SCALE / 5n,
    feeFloor: RATE_SCALE / 200n,
    target: {
      troveId: 1,
      status: "Active" as const,
      entireCollateral: 1_000_000_000n,
      entireDebt: 1_000_000_000n,
      annualInterestRate: RATE_SCALE / 20n,
      collateralRatio: 2n * RATE_SCALE,
      eligible: true,
    },
  };
  return {
    observedAt: "2026-09-07T00:00:00.000Z",
    ledger: 123n,
    ledgerStart: 123n,
    ledgerEnd: 123n,
    ledgerSpan: 0,
    registry: "registry",
    registryVersion: 9,
    expectedRegistryVersion: 9,
    registryVersionSupported: true,
    starUsd: "starUSD",
    starUsdMatchesDeployment: true,
    tokens: [nativeSac],
    topologyMatchesDeployment: true,
    baseRate: 0n,
    decayedBaseRate: 0n,
    iterationLimit: 1,
    routing: routeRedemption(amount, [branch]),
    branches: [
      {
        ...branch,
        branchManager: "manager",
        registeredBranchMatchesDeployment: true,
        redemptionRate: RATE_SCALE / 100n,
        allocation: amount,
      },
    ],
    projection: {
      redeemedDebt: amount,
      collateralSent: 60_000_000n,
      collateralFee: 500_000n,
      branchesUsed: 1,
      iterations: 1,
      targetBranchId: "xlm",
      targetTroveId: 1,
    },
    blockedReasons: [],
    ...overrides,
  };
}

function config(overrides: Partial<RedemptionPolicyConfig> = {}): RedemptionPolicyConfig {
  return {
    maximumFee: RATE_SCALE / 20n,
    maximumSnapshotAgeMs: 15_000,
    inventoryCostBps: 9_000n,
    minimumProfitBaseUnits: 100_000n,
    minimumCollateralOutputBaseUnits: 1n,
    minimumStarUsdReserveBaseUnits: 5_000_000n,
    cooldownMs: 300_000,
    nativeCollateralSac: nativeSac,
    ...overrides,
  };
}

describe("redemption automation policy", () => {
  it("values XLM output, inventory, and the exact transaction fee", () => {
    const decision = evaluateRedemptionPolicy(config(), {
      snapshot: snapshot(),
      result: {
        redeemedDebt: 10_000_000n,
        collateralSent: 60_000_000n,
      },
      totalTransactionFeeStroops: 1_000_000n,
      starUsdBalance: 20_000_000n,
      nowMs: Date.parse("2026-09-07T00:00:05.000Z"),
    });

    expect(decision).toMatchObject({
      ready: true,
      collateralValue: 12_000_000n,
      inventoryCost: 9_000_000n,
      transactionFeeValue: 200_000n,
      expectedProfit: 2_800_000n,
      profitIncludesExactTransactionFee: true,
    });
  });

  it("fails closed for stale quotes, low reserves, cooldown, and low profit", () => {
    const decision = evaluateRedemptionPolicy(config({ minimumProfitBaseUnits: 5_000_000n }), {
      snapshot: snapshot(),
      totalTransactionFeeStroops: 1_000_000n,
      starUsdBalance: 12_000_000n,
      lastConfirmedAt: "2026-09-07T00:00:00.000Z",
      nowMs: Date.parse("2026-09-07T00:00:20.000Z"),
    });

    expect(decision.ready).toBe(false);
    expect(decision.blockers).toEqual(
      expect.arrayContaining([
        "redemption quote is stale",
        "starUSD inventory would fall below the configured reserve",
        "redemption cooldown is active",
        "projected redemption profit is below the configured minimum",
      ]),
    );
    expect(decision.nextEligibleAt).toBe("2026-09-07T00:05:00.000Z");
  });

  it("refuses collateral that cannot be valued as native XLM", () => {
    const value = snapshot();
    const firstBranch = value.branches[0];
    if (!firstBranch) throw new Error("test redemption branch is missing");
    value.branches[0] = { ...firstBranch, token: "non-native-sac" };
    const decision = evaluateRedemptionPolicy(config(), {
      snapshot: value,
      nowMs: Date.parse("2026-09-07T00:00:05.000Z"),
    });

    expect(decision.ready).toBe(false);
    expect(decision.expectedProfit).toBeNull();
    expect(decision.blockers).toContain(
      "automated profitability currently supports only native XLM collateral",
    );
  });

  it("rounds inventory and fee costs up at the one-base-unit boundary", () => {
    const value = snapshot();
    const branch = value.branches[0];
    if (!branch || !value.projection) throw new Error("test redemption projection is missing");
    value.branches[0] = { ...branch, price: 1n };
    const decision = evaluateRedemptionPolicy(
      config({
        inventoryCostBps: 1n,
        minimumProfitBaseUnits: 0n,
        minimumStarUsdReserveBaseUnits: 0n,
      }),
      {
        snapshot: value,
        result: { redeemedDebt: 1n, collateralSent: RATE_SCALE },
        totalTransactionFeeStroops: 1n,
        starUsdBalance: 10n,
        nowMs: Date.parse("2026-09-07T00:00:05.000Z"),
      },
    );

    expect(decision).toMatchObject({
      ready: false,
      collateralValue: 1n,
      inventoryCost: 1n,
      transactionFeeValue: 1n,
      expectedProfit: -1n,
    });
  });
});

it("does not value received collateral at the higher redemption payout quote", () => {
  const quote = snapshot();
  quote.branches[0]!.redemptionPrice = (quote.branches[0]!.price * 102n) / 100n;
  const decision = evaluateRedemptionPolicy(config(), {
    snapshot: quote,
    nowMs: Date.parse("2026-09-07T00:00:05.000Z"),
  });
  expect(decision.targetPrice).toBe(quote.branches[0]!.price);
  expect(decision.collateralValue).toBe(12_000_000n);
});
