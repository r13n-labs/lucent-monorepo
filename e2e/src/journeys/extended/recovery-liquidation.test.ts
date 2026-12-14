/**
 * RISK-01..03 and LIQ-01..05 on deployed Wasm.
 *
 * Lucent difference: proportional capped compensation, not EVM gas reserve.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  OFFSET_SP_DEPOSIT,
  OFFSET_TARGET_BORROWED,
  OFFSET_TARGET_COLLATERAL,
  ORACLE_PRICE_015,
  ORACLE_PRICE_020,
  PROVIDER_BORROWED,
  PROVIDER_COLLATERAL,
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../../constants.js";
import { riskParamBigint } from "../../deployment.js";
import {
  ERR_CANNOT_REDISTRIBUTE,
  ERR_NOTHING_TO_LIQUIDATE,
  ERR_RECOVERY_ADJUSTMENT,
} from "../../errors.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import {
  assertSnapshotUnchanged,
  snapshotCallerAndPools,
} from "../../harness/snapshot.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import {
  expectedActivePlusDefaultAfter,
  expectedLiquidatedCollateral,
  expectedLiquidatedDebt,
} from "../../harness/conservation.js";
import { asTotals, openAboveTip } from "../helpers.js";

describe("RISK-01 MCR versus CCR and LIQ-01 mixed conservation", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let safeId: number;
  let riskyId: number;
  let liquidatedDebt: bigint;
  let liquidatedColl: bigint;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const safe = await openAboveTip(fx, fx.borrowerA, {
      collateral: PROVIDER_COLLATERAL,
      borrowed: PROVIDER_BORROWED,
    });
    safeId = safe.id;
    await sdk.provideToSp(fx.borrowerA, OFFSET_SP_DEPOSIT, true);
    const risky = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 8n,
    });
    riskyId = risky.id;
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const tcr = await fx.clients.totalCollateralRatio(fx.admin);
    expect(tcr).toBeLessThan(
      riskParamBigint(fx.deployment, "critical_collateral_ratio"),
    );
    const latest = await fx.clients.latestTrove(fx.admin, riskyId);
    liquidatedDebt = latest.entire_debt;
    liquidatedColl = latest.entire_collateral;
  }, 600_000);

  afterAll(async () => {
    if (fx) {
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    }
  });

  it("RISK-01: a trove at/above MCR cannot be liquidated in recovery mode", async () => {
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(
      sdk.batchLiquidateTroves(fx.borrowerB, [safeId]),
    ).rejects.toThrow(ERR_NOTHING_TO_LIQUIDATE);
    expect(
      (await fx.clients.troveStatus(fx.admin, safeId)).toLowerCase(),
    ).toContain("active");
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "RISK-01 safe trove");
  });

  it("LIQ-01: mixed offset + redistribution conserves every base unit", async () => {
    const reserve = riskParamBigint(
      fx.deployment,
      "minimum_stability_pool_balance",
    );
    const deposits = await fx.clients.spTotalDeposits(fx.admin);
    expect(deposits).toBeGreaterThan(reserve);
    expect(deposits).toBeLessThan(liquidatedDebt);
    const totals = asTotals(
      await sdk.batchLiquidateTroves(fx.borrowerB, [riskyId]),
    );
    expect(totals.troves_liquidated).toBe(1);
    expect(
      expectedLiquidatedDebt({
        debtOffset: totals.debt_offset,
        debtRedistributed: totals.debt_redistributed,
      }),
    ).toBe(liquidatedDebt);
    expect(
      expectedLiquidatedCollateral({
        collateralToSp: totals.collateral_to_sp,
        collateralRedistributed: totals.collateral_redistributed,
        borrowerSurplus: totals.collateral_surplus,
        liquidatorCompensation: totals.collateral_compensation,
      }),
    ).toBe(liquidatedColl);
    expect(await fx.clients.spTotalDeposits(fx.admin)).toBe(
      deposits - totals.debt_offset,
    );
    expect(await fx.clients.defaultPoolDebt(fx.admin)).toBeGreaterThanOrEqual(
      totals.debt_redistributed,
    );
    expect(
      (await fx.clients.troveStatus(fx.admin, riskyId)).toLowerCase(),
    ).toMatch(/liquidat/);
  });
});

describe("RISK-02 recovery-mode borrower operations", () => {
  let fx: Fixture;
  let sdk: SdkMutations;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
  }, 120_000);

  afterAll(async () => {
    if (fx) {
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    }
  });

  it("RISK-02: collateral withdrawal without matching repayment is rejected", async () => {
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: 4_000n * UNIT,
      borrowed: 200n * UNIT,
    });
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: opened.id,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: UNIT,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(ERR_RECOVERY_ADJUSTMENT);
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "RISK-02 unmatched withdrawal");
  });
});

describe("RISK-03 final trove", () => {
  it("RISK-03: a liquidation batch that would empty the branch rolls back", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const ids: number[] = [];
    for (let id = 1; id <= 32; id += 1) {
      try {
        const status = await fx.clients.troveStatus(fx.admin, id);
        if (/active|zombie/i.test(status)) {
          ids.push(id);
        }
      } catch {
        // missing id
      }
    }
    expect(ids.length).toBeGreaterThan(0);
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(sdk.batchLiquidateTroves(fx.borrowerB, ids)).rejects.toThrow(
      ERR_CANNOT_REDISTRIBUTE,
    );
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "RISK-03 empty-branch batch");
    expect(await fx.clients.activeCount(fx.admin)).toBeGreaterThan(0);
  });
});

describe("LIQ-02 duplicates and rollback", () => {
  it("LIQ-02: an invalid candidate after a valid one rolls back the whole batch", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const risky = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 5n,
    });
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerC.publicKey(),
    });
    const missingId = 4_000_000;
    await expect(
      sdk.batchLiquidateTroves(fx.borrowerB, [risky.id, missingId]),
    ).rejects.toThrow();
    expect(
      (await fx.clients.troveStatus(fx.admin, risky.id)).toLowerCase(),
    ).toContain("active");
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerC.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "LIQ-02 invalid candidate");
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
  });
});

describe("LIQ-03 compensation and zero-SP boundary", () => {
  it("LIQ-03: empty SP pays zero compensation; mixed offset never exceeds the cap", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const cap = riskParamBigint(fx.deployment, "collateral_gas_comp_cap");
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const deposits = await fx.clients.spTotalDeposits(fx.admin);
    if (deposits === 0n) {
      const emptyTarget = await openAboveTip(fx, fx.borrowerC, {
        collateral: OFFSET_TARGET_COLLATERAL,
        borrowed: OFFSET_TARGET_BORROWED,
        rateBump: RATE_SCALE / 4n,
      });
      await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
      const emptyTotals = asTotals(
        await sdk.batchLiquidateTroves(fx.borrowerB, [emptyTarget.id]),
      );
      expect(emptyTotals.collateral_compensation).toBe(0n);
      expect(emptyTotals.debt_offset).toBe(0n);
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    }
    await openAboveTip(fx, fx.borrowerA, {
      collateral: PROVIDER_COLLATERAL,
      borrowed: PROVIDER_BORROWED,
    });
    await sdk.provideToSp(fx.borrowerA, OFFSET_SP_DEPOSIT, true);
    const mixed = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 3n,
    });
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const mixedTotals = asTotals(
      await sdk.batchLiquidateTroves(fx.borrowerB, [mixed.id]),
    );
    expect(mixedTotals.collateral_compensation).toBeLessThanOrEqual(cap);
    if (mixedTotals.debt_offset === 0n) {
      expect(mixedTotals.collateral_compensation).toBe(0n);
    }
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
  });
});

describe("LIQ-04 interest-bearing liquidation", () => {
  it("LIQ-04: interest-bearing liquidation conserves branch debt", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const opened = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 9n,
    });
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const latest = await fx.clients.latestTrove(fx.admin, opened.id);
    const activeBefore = await fx.clients.activePoolDebt(fx.admin);
    const defaultBefore = await fx.clients.defaultPoolDebt(fx.admin);
    const totals = asTotals(
      await sdk.batchLiquidateTroves(fx.borrowerB, [opened.id]),
    );
    expect(
      expectedLiquidatedDebt({
        debtOffset: totals.debt_offset,
        debtRedistributed: totals.debt_redistributed,
      }),
    ).toBe(latest.entire_debt);
    const activeAfter = await fx.clients.activePoolDebt(fx.admin);
    const defaultAfter = await fx.clients.defaultPoolDebt(fx.admin);
    expect(activeAfter + defaultAfter).toBe(
      expectedActivePlusDefaultAfter({
        activeBefore,
        defaultBefore,
        debtOffset: totals.debt_offset,
      }),
    );
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
  });
});
