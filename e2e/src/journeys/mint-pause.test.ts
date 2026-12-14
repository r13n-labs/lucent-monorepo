/**
 * Mint-pause e2e: pause blocks debt entry; safe adjustments still work.
 *
 * Requires:
 *   docker compose -f e2e/docker-compose.yml up -d
 *   e2e/scripts/bootstrap-local.sh
 *   cd e2e && npm test -- mint-pause
 *
 * Expected protocol behavior (BorrowerOperations + BranchManager):
 * - pause_minting_debt → minting_debt_allowed = false
 * - open_trove and adjust debt_increase fail with MintingDebtPaused
 * - debt_repayment and collateral_deposit still succeed while paused
 * - unpause restores minting; open / debt increase work again
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_DEBT_INCREASE,
  USER_MAX_FEE,
} from "../constants.js";
import { ERR_MINTING_DEBT_PAUSED } from "../errors.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

describe("mint pause", () => {
  let fx: Fixture;
  let bootstrapId: number;
  let troveA: number;

  beforeAll(async () => {
    fx = await getFixture();
    bootstrapId = fx.deployment.bootstrap.trove_id;
    // Defensive: bootstrap leaves minting unpaused; prior failed runs may not.
    if (!(await fx.clients.mintingDebtAllowed(fx.admin))) {
      await fx.clients.unpauseMintingDebt(fx.admin);
    }
    expect(await fx.clients.mintingDebtAllowed(fx.admin)).toBe(true);
  }, 600_000);

  afterAll(async () => {
    // Never leave the shared local branch paused for later suites.
    if (!fx) {
      return;
    }
    try {
      if (!(await fx.clients.mintingDebtAllowed(fx.admin))) {
        await fx.clients.unpauseMintingDebt(fx.admin);
      }
    } catch (err) {
      console.warn(
        `[mint-pause] afterAll unpause failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }, 300_000);

  it("opens a user trove while minting is allowed", async () => {
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    const opened = await fx.clients.openTrove(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    troveA = opened.id;
    expect(troveA).toBeGreaterThan(0);
    const owner = await fx.clients.nftOwner(fx.borrowerA, troveA);
    expect(owner).toBe(fx.borrowerA.publicKey());
  });

  it("admin pauses minting debt and minting_debt_allowed is false", async () => {
    await fx.clients.pauseMintingDebt(fx.admin);
    expect(await fx.clients.mintingDebtAllowed(fx.admin)).toBe(false);
  });

  it("rejects open_trove by another user while paused", async () => {
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    await expect(
      fx.clients.openTrove(fx.borrowerB, {
        collateral: USER_COLLATERAL,
        borrowed: USER_BORROWED,
        annualRate: tipRate + RATE_SCALE / 100n,
        maximumUpfrontFee: USER_MAX_FEE,
        orderingHint: { previous_id: tip, next_id: null },
      }),
    ).rejects.toThrow(ERR_MINTING_DEBT_PAUSED);
  });

  it("rejects adjust_trove debt_increase while paused", async () => {
    const before = await fx.clients.latestTrove(fx.borrowerA, troveA);
    await expect(
      fx.clients.adjustTrove(fx.borrowerA, {
        troveId: troveA,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: USER_DEBT_INCREASE,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: USER_MAX_FEE,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_MINTING_DEBT_PAUSED);

    const after = await fx.clients.latestTrove(fx.borrowerA, troveA);
    // Rejected path must not mint or mutate stored state. Prefer recorded
    // principal over entire_debt: the view accrues interest between reads
    // while the failed adjust still costs wall-clock / ledger time.
    expect(BigInt(String(after.trove.debt ?? 0))).toBe(
      BigInt(String(before.trove.debt ?? 0)),
    );
    expect(after.entire_collateral).toBe(before.entire_collateral);
    expect(BigInt(String(after.trove.annual_interest_rate ?? 0))).toBe(
      BigInt(String(before.trove.annual_interest_rate ?? 0)),
    );
  });

  it("allows adjust_trove debt_repayment while paused", async () => {
    const before = await fx.clients.latestTrove(fx.borrowerA, troveA);
    // Open is at ~min debt (100 starUSD + fee). Repay only a dust amount so we
    // stay above minimum_debt (Error #17 BelowMinimumDebt if repay is too large).
    const dustRepay = 1_000_000n; // 0.1 starUSD
    await fx.clients.adjustTrove(fx.borrowerA, {
      troveId: troveA,
      adjustment: {
        collateral_deposit: 0n,
        collateral_withdrawal: 0n,
        debt_increase: 0n,
        debt_repayment: dustRepay,
      },
      maximumUpfrontFee: 0n,
      orderingHint: { previous_id: null, next_id: null },
    });
    const after = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(after.entire_debt < before.entire_debt).toBe(true);
  });

  it("allows adjust_trove collateral_deposit while paused", async () => {
    const deposit = 50n * UNIT;
    const before = await fx.clients.latestTrove(fx.borrowerA, troveA);
    await fx.clients.adjustTrove(fx.borrowerA, {
      troveId: troveA,
      adjustment: {
        collateral_deposit: deposit,
        collateral_withdrawal: 0n,
        debt_increase: 0n,
        debt_repayment: 0n,
      },
      maximumUpfrontFee: 0n,
      orderingHint: { previous_id: null, next_id: null },
    });
    const after = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(after.entire_collateral).toBe(before.entire_collateral + deposit);
  });

  it("admin unpauses and debt increase works again", async () => {
    await fx.clients.unpauseMintingDebt(fx.admin);
    expect(await fx.clients.mintingDebtAllowed(fx.admin)).toBe(true);

    const before = await fx.clients.latestTrove(fx.borrowerA, troveA);
    await fx.clients.adjustTrove(fx.borrowerA, {
      troveId: troveA,
      adjustment: {
        collateral_deposit: 0n,
        collateral_withdrawal: 0n,
        debt_increase: USER_DEBT_INCREASE,
        debt_repayment: 0n,
      },
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: null, next_id: null },
    });
    const after = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(after.entire_debt >= before.entire_debt + USER_DEBT_INCREASE).toBe(
      true,
    );

    // Also confirm a fresh open succeeds after unpause.
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    const opened = await fx.clients.openTrove(fx.borrowerB, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    expect(opened.id).toBeGreaterThan(0);
  });
});
