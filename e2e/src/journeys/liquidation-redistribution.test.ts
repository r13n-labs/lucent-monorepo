/**
 * Empty Stability Pool redistribution liquidation e2e.
 *
 * Port of scripts/testnet/journey-suite.sh redistribution_* steps:
 *   survivor open → ensure SP empty → under-coll target open → lower price →
 *   batch_liquidate (debt_offset == 0) → DefaultPool debt up →
 *   survivor redistributed_debt_gain > 0 → restore oracle.
 *
 * Requires the Stability Pool to have no usable deposits (total_deposits at
 * most the configured minimum reserve). Drain this suite's actor first; if
 * foreign deposits remain, re-run bootstrap-local.sh.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  OFFSET_TARGET_BORROWED,
  OFFSET_TARGET_COLLATERAL,
  ORACLE_PRICE_015,
  ORACLE_PRICE_020,
  PROVIDER_BORROWED,
  PROVIDER_COLLATERAL,
  RATE_SCALE,
  UNIT,
  USER_MAX_FEE,
} from "../constants.js";
import { sacBalance, assertGte, transferSac } from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

/** Matches risk_parameters.minimum_stability_pool_balance in the branch profile. */
const MIN_SP_BALANCE = UNIT;

describe("liquidation redistribution (empty SP)", () => {
  let fx: Fixture;
  let survivorId: number;
  let targetId: number;

  beforeAll(async () => {
    fx = await getFixture();
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);

    // Drain any SP deposit still held by B from earlier journeys.
    const depB = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    if (depB.compounded_deposit > 0n || depB.collateral_gain > 0n) {
      await fx.clients.withdrawFromSp(
        fx.borrowerB,
        depB.compounded_deposit,
        true,
      );
    }
    const depA = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    if (depA.compounded_deposit > 0n || depA.collateral_gain > 0n) {
      await fx.clients.withdrawFromSp(
        fx.borrowerA,
        depA.compounded_deposit,
        true,
      );
    }

    const spTotal = await fx.clients.spTotalDeposits(fx.admin);
    if (spTotal > MIN_SP_BALANCE) {
      throw new Error(
        `Stability Pool still has ${spTotal} deposits (need <= ${MIN_SP_BALANCE} ` +
          `for pure redistribution). Withdraw foreign deposits or re-run ` +
          `e2e/scripts/bootstrap-local.sh on a fresh Quickstart.`,
      );
    }

    const bootstrapId = fx.deployment.bootstrap.trove_id;
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));

    // Survivor (B): well-collateralized; absorbs redistribution.
    const survivorOpen = await fx.clients.openTrove(fx.borrowerB, {
      collateral: PROVIDER_COLLATERAL,
      borrowed: PROVIDER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE * 10n,
      orderingHint: { previous_id: tip, next_id: null },
    });
    survivorId = survivorOpen.id;
    expect(survivorId).toBeGreaterThan(0);

    const tip2 = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tip2Latest = await fx.clients.latestTrove(fx.admin, tip2);
    const tip2Rate = BigInt(String(tip2Latest.trove.annual_interest_rate ?? 0));

    // Target (C): healthy at $0.20, liquidatable at $0.15.
    const targetOpen = await fx.clients.openTrove(fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      annualRate: tip2Rate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip2, next_id: null },
    });
    targetId = targetOpen.id;
    expect(targetId).toBeGreaterThan(0);
  }, 600_000);

  afterAll(async () => {
    if (!fx) {
      return;
    }
    try {
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    } catch (err) {
      console.warn(
        `[e2e] oracle restore failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (survivorId) {
      try {
        const status = await fx.clients.troveStatus(fx.admin, survivorId);
        if (/active/i.test(status)) {
          const latest = await fx.clients.latestTrove(fx.admin, survivorId);
          const maxDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;
          const star = fx.deployment.assets.star_usd.sac;
          const bal = await sacBalance(
            fx.network,
            star,
            fx.borrowerB.publicKey(),
            fx.borrowerB,
          );
          if (bal < maxDebt) {
            const aBal = await sacBalance(
              fx.network,
              star,
              fx.borrowerA.publicKey(),
              fx.borrowerA,
            );
            if (aBal >= maxDebt - bal) {
              await transferSac({
                network: fx.network,
                sac: star,
                from: fx.borrowerA,
                to: fx.borrowerB.publicKey(),
                amount: maxDebt - bal,
                fromIdentity: "e2e-borrower_a",
              });
            }
          }
          await fx.clients.closeTrove(fx.borrowerB, survivorId, maxDebt);
        }
      } catch {
        // leave survivor open if cleanup fails
      }
    }
  }, 300_000);

  it("redistributes debt and collateral with an empty Stability Pool", async () => {
    const defaultDebtBefore = await fx.clients.defaultPoolDebt(fx.admin);
    const defaultCollBefore = await fx.clients.defaultPoolCollateral(fx.admin);

    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    expect(await fx.clients.oraclePrice(fx.admin)).toBe(ORACLE_PRICE_015);

    const totals = await fx.clients.batchLiquidateTroves(fx.borrowerA, [
      targetId,
    ]);

    expect(totals.troves_liquidated).toBe(1);
    expect(totals.debt_offset).toBe(0n);
    assertGte(totals.debt_redistributed, 1n, "redistributed debt");
    assertGte(totals.collateral_redistributed, 1n, "redistributed collateral");

    const status = await fx.clients.troveStatus(fx.admin, targetId);
    expect(status.toLowerCase()).toMatch(/closed|liquidation/);

    const defaultDebtAfter = await fx.clients.defaultPoolDebt(fx.admin);
    const defaultCollAfter = await fx.clients.defaultPoolCollateral(fx.admin);
    assertGte(
      defaultDebtAfter,
      defaultDebtBefore + 1n,
      "DefaultPool debt increased",
    );
    assertGte(
      defaultCollAfter,
      defaultCollBefore + 1n,
      "DefaultPool collateral increased",
    );

    const survivor = await fx.clients.latestTrove(fx.admin, survivorId);
    assertGte(
      survivor.redistributed_debt_gain ?? 0n,
      1n,
      "survivor redistributed debt gain",
    );
  });

  it("restores the mock oracle to the reviewed price", async () => {
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    expect(await fx.clients.oraclePrice(fx.admin)).toBe(ORACLE_PRICE_020);
  });
});
