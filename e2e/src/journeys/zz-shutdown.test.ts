/**
 * Irreversible branch shutdown e2e (gated).
 *
 * CRITICAL: this permanently shuts down the local branch. After it runs you
 * must re-bootstrap (`e2e/scripts/bootstrap-local.sh`, typically with a fresh
 * Quickstart volume) before other journeys will pass.
 *
 * The `zz-` prefix sorts this file **last** under vitest's default include
 * order so an accidental `E2E_SHUTDOWN=1 npm test` (no filter) does not brick
 * the branch mid-suite.
 *
 * Enable with:
 *   E2E_SHUTDOWN=1 npm test -- zz-shutdown
 *
 * Without the env var the suite is skipped so default `npm test` stays safe.
 *
 * Steps when enabled:
 *   1. Restore oracle to $0.20
 *   2. Open a funded user trove (close path after shutdown)
 *   3. Drop mock price far enough that system TCR < SCR (100%)
 *   4. Permissionless `branch_manager.shutdown()`
 *   5. Assert terminal state + blocked open/adjust + owner close still works
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  ORACLE_PRICE_020,
  ORACLE_PRICE_SHUTDOWN,
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../constants.js";
import { ERR_ALREADY_SHUTDOWN, ERR_PROTOCOL_SHUTDOWN } from "../errors.js";
import { sacBalance, transferSac } from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

const SHUTDOWN_ENABLED = process.env.E2E_SHUTDOWN === "1";

const describeShutdown = SHUTDOWN_ENABLED ? describe : describe.skip;

describeShutdown("irreversible branch shutdown (E2E_SHUTDOWN=1)", () => {
  let fx: Fixture;
  let closeTroveId: number;
  let bootstrapId: number;

  beforeAll(async () => {
    fx = await getFixture();
    bootstrapId = fx.deployment.bootstrap.trove_id;

    // Always start from the reviewed mock price before the intentional crash.
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);

    const allowed = await fx.clients.mintingDebtAllowed(fx.admin);
    expect(allowed).toBe(true);
    const shutdownBefore = await fx.clients.shutdownTime(fx.admin);
    expect(shutdownBefore).toBe(0n);

    // Funded trove that the owner will close after shutdown (invariant:
    // owner close remains available in final-unwind mode).
    // Open B first so starUSD is available to top up A's close repayment
    // (borrowed mint equals requested amount; entire_debt includes upfront fee).
    let tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    let tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    let tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    await fx.clients.openTrove(fx.borrowerB, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });

    tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    const opened = await fx.clients.openTrove(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    closeTroveId = opened.id;
    expect(closeTroveId).toBeGreaterThan(0);

    // Ensure A holds enough starUSD to repay entire debt on close.
    const latest = await fx.clients.latestTrove(fx.borrowerA, closeTroveId);
    const need = latest.entire_debt + CLOSE_DEBT_HEADROOM;
    const star = fx.deployment.assets.star_usd.sac;
    const bal = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    if (bal < need) {
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerB,
        to: fx.borrowerA.publicKey(),
        amount: need - bal,
        fromIdentity: "e2e-borrower_b",
      });
    }
  }, 600_000);

  afterAll(async () => {
    // Branch is terminal after this file; oracle restore is best-effort only.
    if (!fx) {
      return;
    }
    try {
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    } catch {
      // ignore — re-bootstrap is required regardless
    }
    console.warn(
      "[e2e] irreversible shutdown completed — re-run bootstrap-local.sh " +
        "(fresh Quickstart volume recommended) before further journeys",
    );
  }, 120_000);

  it("permissionlessly shuts down once TCR is below SCR", async () => {
    // Drop price far below any residual coll/debt mix from prior suites so
    // system TCR < shutdown_collateral_ratio (RATE_SCALE = 100%).
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_SHUTDOWN);

    const tcr = await fx.clients.totalCollateralRatio(fx.admin);
    // SCR = 100% of RATE_SCALE in the testnet-xlm profile.
    expect(tcr < RATE_SCALE).toBe(true);

    // Permissionless: any funded caller may invoke when threshold is met.
    const ts = await fx.clients.shutdown(fx.borrowerB);
    expect(ts).toBeGreaterThan(0n);

    const shutdownTime = await fx.clients.shutdownTime(fx.admin);
    expect(shutdownTime).toBe(ts);
    expect(shutdownTime).toBeGreaterThan(0n);

    // Terminal gate is independent of the reversible mint pause flag.
    const minting = await fx.clients.mintingDebtAllowed(fx.admin);
    expect(minting).toBe(false);

    // Second call is rejected (AlreadyShutdown on BranchManager = #14).
    await expect(fx.clients.shutdown(fx.borrowerB)).rejects.toThrow(
      ERR_ALREADY_SHUTDOWN,
    );
  });

  it("rejects open_trove after shutdown with ProtocolShutdown", async () => {
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    await expect(
      fx.clients.openTrove(fx.borrowerC, {
        collateral: USER_COLLATERAL,
        borrowed: USER_BORROWED,
        annualRate: RATE_SCALE / 10n,
        maximumUpfrontFee: USER_MAX_FEE,
        orderingHint: { previous_id: tip, next_id: null },
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
  });

  it("rejects adjust_trove (including collateral-only) after shutdown", async () => {
    const before = await fx.clients.latestTrove(fx.borrowerA, closeTroveId);
    await expect(
      fx.clients.adjustTrove(fx.borrowerA, {
        troveId: closeTroveId,
        adjustment: {
          collateral_deposit: UNIT,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);

    const after = await fx.clients.latestTrove(fx.borrowerA, closeTroveId);
    expect(after.entire_collateral).toBe(before.entire_collateral);
    // Principal unchanged; entire_debt may tick with interest across ledgers.
    expect(BigInt(String(after.trove.debt ?? 0))).toBe(
      BigInt(String(before.trove.debt ?? 0)),
    );
  });

  it("owner can still close a funded trove after shutdown", async () => {
    // Invariant: after irreversible shutdown only the owner may close; close
    // remains available even for the final non-liquidatable trove set.
    const latest = await fx.clients.latestTrove(fx.borrowerA, closeTroveId);
    const maximumDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;

    await fx.clients.closeTrove(fx.borrowerA, closeTroveId, maximumDebt);

    const status = await fx.clients.troveStatus(fx.borrowerA, closeTroveId);
    expect(status.toLowerCase()).toContain("closed");

    // Branch remains shut down after owner close.
    expect(await fx.clients.shutdownTime(fx.admin)).toBeGreaterThan(0n);
    expect(await fx.clients.mintingDebtAllowed(fx.admin)).toBe(false);
  });
});
