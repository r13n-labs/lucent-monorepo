/**
 * Interest-delegate e2e: rate-only permission path.
 *
 * Owner sets a bounded delegate; non-owners cannot install or clear it.
 * Rate changes via the delegate require waiting for
 * `minimum_change_period` (and local time advance is flaky), so this suite
 * prefers auth/permission coverage over time-dependent rate mutation.
 *
 * Optional smoke: `register_batch_manager` succeeds once and rejects re-register.
 *
 * Requires:
 *   docker compose -f e2e/docker-compose.yml up -d
 *   e2e/scripts/bootstrap-local.sh
 *   cd e2e && npm test -- interest-delegate
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  RATE_6_PERCENT,
  RATE_SCALE,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../constants.js";
import { riskParamBigint } from "../deployment.js";
import {
  ERR_BATCH_MANAGER_ALREADY_REGISTERED,
  ERR_NOT_TROVE_OWNER,
  ERR_RATE_CHANGE_TOO_SOON,
  ERR_UNAUTHORIZED_INTEREST_MANAGER,
} from "../errors.js";
import { sacBalance, transferSac } from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

describe("interest delegate", () => {
  let fx: Fixture;
  let troveId: number;
  let openRate: bigint;
  let bootstrapId: number;
  let minRate: bigint;
  let maxRate: bigint;
  let minChangePeriod: number;

  beforeAll(async () => {
    fx = await getFixture();
    bootstrapId = fx.deployment.bootstrap.trove_id;
    // Prefer live profile values over hardcoded rate constants.
    minRate = riskParamBigint(fx.deployment, "minimum_annual_interest_rate");
    maxRate = riskParamBigint(fx.deployment, "maximum_annual_interest_rate");
    minChangePeriod = Number(
      riskParamBigint(fx.deployment, "minimum_rate_change_period"),
    );

    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    openRate = tipRate + RATE_SCALE / 100n;
    // Keep open rate inside the profile min/max so delegate bounds can wrap it.
    if (openRate < minRate) {
      openRate = minRate + RATE_SCALE / 100n;
    }
    if (openRate > maxRate - RATE_SCALE / 100n) {
      openRate = RATE_6_PERCENT;
    }

    const opened = await fx.clients.openTrove(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: openRate,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    troveId = opened.id;
    expect(troveId).toBeGreaterThan(0);
  }, 600_000);

  afterAll(async () => {
    if (!fx || !troveId) {
      return;
    }
    try {
      await fx.clients.removeInterestDelegate(fx.borrowerA, troveId);
    } catch {
      // already cleared or never set
    }
    try {
      const latest = await fx.clients.latestTrove(fx.borrowerA, troveId);
      const maxDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;
      const star = fx.deployment.assets.star_usd.sac;
      const bal = await sacBalance(
        fx.network,
        star,
        fx.borrowerA.publicKey(),
        fx.borrowerA,
      );
      if (bal < maxDebt) {
        await transferSac({
          network: fx.network,
          sac: star,
          from: fx.borrowerB,
          to: fx.borrowerA.publicKey(),
          amount: maxDebt - bal,
          fromIdentity: "e2e-borrower_b",
        });
      }
      await fx.clients.closeTrove(fx.borrowerA, troveId, maxDebt);
    } catch {
      // leave open if funding/final-trove guard blocks close
    }
  }, 300_000);

  it("rejects a non-owner set_interest_delegate", async () => {
    const before = await fx.clients.interestDelegate(fx.admin, troveId);
    expect(before).toBeNull();

    await expect(
      fx.clients.setInterestDelegate(fx.borrowerB, {
        troveId,
        delegate: fx.borrowerB.publicKey(),
        minimumRate: minRate,
        maximumRate: maxRate,
        minimumChangePeriod: minChangePeriod,
      }),
    ).rejects.toThrow(ERR_NOT_TROVE_OWNER);

    const after = await fx.clients.interestDelegate(fx.admin, troveId);
    expect(after).toBeNull();
  });

  it("owner sets B as interest delegate with a valid rate range", async () => {
    // Bounds come from deployment.risk_parameters (branch profile).
    await fx.clients.setInterestDelegate(fx.borrowerA, {
      troveId,
      delegate: fx.borrowerB.publicKey(),
      minimumRate: minRate,
      maximumRate: maxRate,
      minimumChangePeriod: minChangePeriod,
    });

    const delegate = await fx.clients.interestDelegate(fx.admin, troveId);
    expect(delegate).not.toBeNull();
    expect(delegate!.account).toBe(fx.borrowerB.publicKey());
    expect(delegate!.minimum_rate).toBe(minRate);
    expect(delegate!.maximum_rate).toBe(maxRate);
    expect(delegate!.minimum_change_period).toBe(minChangePeriod);
  });

  it("rejects a non-owner remove_interest_delegate", async () => {
    await expect(
      fx.clients.removeInterestDelegate(fx.borrowerB, troveId),
    ).rejects.toThrow(ERR_NOT_TROVE_OWNER);

    const still = await fx.clients.interestDelegate(fx.admin, troveId);
    expect(still).not.toBeNull();
    expect(still!.account).toBe(fx.borrowerB.publicKey());
  });

  it("delegate rate-only adjust is rejected under the change-period cooldown", async () => {
    // Delegate authority is rate-only: token moves stay owner-only.
    // Immediately after open, min change period (60s) and ledger time mean
    // a same-session rate change must fail closed (RateChangeTooSoon).
    // Local time advance is flaky — we assert the rejection path, not a success.
    const before = await fx.clients.latestTrove(fx.borrowerA, troveId);
    const beforeRate = BigInt(String(before.trove.annual_interest_rate));
    // Pick a new rate still inside the delegate band and above the tip if needed.
    let newRate = beforeRate + RATE_SCALE / 100n;
    if (newRate > maxRate) {
      newRate = beforeRate > minRate ? beforeRate - RATE_SCALE / 100n : minRate;
    }

    await expect(
      fx.clients.adjustTrove(fx.borrowerB, {
        troveId,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        newAnnualRate: newRate,
        maximumUpfrontFee: USER_MAX_FEE,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_RATE_CHANGE_TOO_SOON);

    const latest = await fx.clients.latestTrove(fx.borrowerA, troveId);
    expect(BigInt(String(latest.trove.annual_interest_rate))).toBe(beforeRate);
    expect(latest.entire_collateral).toBe(before.entire_collateral);
    // entire_debt can tick from interest; recorded principal must not change.
    expect(BigInt(String(latest.trove.debt ?? 0))).toBe(
      BigInt(String(before.trove.debt ?? 0)),
    );
  });

  it("non-delegate cannot perform a rate-only adjust", async () => {
    // C is not the owner and not the installed delegate.
    const before = await fx.clients.latestTrove(fx.borrowerA, troveId);
    const beforeRate = BigInt(String(before.trove.annual_interest_rate));
    await expect(
      fx.clients.adjustTrove(fx.borrowerC, {
        troveId,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        newAnnualRate: RATE_6_PERCENT,
        maximumUpfrontFee: USER_MAX_FEE,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_UNAUTHORIZED_INTEREST_MANAGER);

    const latest = await fx.clients.latestTrove(fx.borrowerA, troveId);
    expect(BigInt(String(latest.trove.annual_interest_rate))).toBe(beforeRate);
  });

  it("owner remove_interest_delegate clears the delegate", async () => {
    await fx.clients.removeInterestDelegate(fx.borrowerA, troveId);
    const after = await fx.clients.interestDelegate(fx.admin, troveId);
    expect(after).toBeNull();
  });

  it("register_batch_manager smoke: re-register fails once registered", async () => {
    // Use borrower C as a disposable batch manager identity. Full batch join
    // is out of scope; this only checks the registration entrypoint.
    // On a shared local chain C may already be registered from a prior run
    // (Contract #25 BatchManagerAlreadyRegistered) — treat that as success.
    const params = {
      minimumRate: minRate,
      maximumRate: maxRate,
      minimumChangePeriod: minChangePeriod,
      annualRate: RATE_6_PERCENT,
      annualManagementFee: RATE_SCALE / 100n, // 1%
    };

    try {
      await fx.clients.registerBatchManager(fx.borrowerC, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!ERR_BATCH_MANAGER_ALREADY_REGISTERED.test(msg)) {
        throw err;
      }
    }

    await expect(
      fx.clients.registerBatchManager(fx.borrowerC, params),
    ).rejects.toThrow(ERR_BATCH_MANAGER_ALREADY_REGISTERED);
  });
});
