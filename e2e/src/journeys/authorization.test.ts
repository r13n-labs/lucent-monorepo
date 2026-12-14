/**
 * Authorization e2e: non-owners cannot mutate another user's trove.
 *
 * Mirrors scripts/testnet/journey-suite.sh authorization_failure_verified.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../constants.js";
import { ERR_NOT_AUTHORIZED_FOR_TROVE } from "../errors.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

describe("authorization", () => {
  let fx: Fixture;
  let ownerTrove: number;

  beforeAll(async () => {
    fx = await getFixture();
    const bootstrapId = fx.deployment.bootstrap.trove_id;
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
    ownerTrove = opened.id;
    expect(ownerTrove).toBeGreaterThan(0);
  }, 600_000);

  afterAll(async () => {
    // Best-effort cleanup so later journeys are not crowded with extra troves.
    if (!fx || !ownerTrove) {
      return;
    }
    try {
      const latest = await fx.clients.latestTrove(fx.borrowerA, ownerTrove);
      const maxDebt = latest.entire_debt + 50n * UNIT;
      const star = fx.deployment.assets.star_usd.sac;
      const { sacBalance, transferSac } = await import("../harness/balances.js");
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
      await fx.clients.closeTrove(fx.borrowerA, ownerTrove, maxDebt);
    } catch {
      // leave open if funding fails; bootstrap must still remain
    }
  }, 300_000);

  it("rejects a non-owner collateral withdrawal", async () => {
    const before = await fx.clients.latestTrove(fx.borrowerA, ownerTrove);
    await expect(
      fx.clients.adjustTrove(fx.borrowerB, {
        troveId: ownerTrove,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: UNIT,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_NOT_AUTHORIZED_FOR_TROVE);

    const after = await fx.clients.latestTrove(fx.borrowerA, ownerTrove);
    expect(after.entire_collateral).toBe(before.entire_collateral);
    // Principal unchanged; entire_debt may tick with interest across ledgers.
    expect(BigInt(String(after.trove.debt ?? 0))).toBe(
      BigInt(String(before.trove.debt ?? 0)),
    );
    expect(BigInt(String(after.trove.annual_interest_rate ?? 0))).toBe(
      BigInt(String(before.trove.annual_interest_rate ?? 0)),
    );
  });

  it("rejects a non-owner close", async () => {
    const before = await fx.clients.troveStatus(fx.borrowerA, ownerTrove);
    expect(before.toLowerCase()).toContain("active");
    const latest = await fx.clients.latestTrove(fx.borrowerA, ownerTrove);
    await expect(
      fx.clients.closeTrove(
        fx.borrowerB,
        ownerTrove,
        latest.entire_debt + 50n * UNIT,
      ),
    ).rejects.toThrow(ERR_NOT_AUTHORIZED_FOR_TROVE);

    const status = await fx.clients.troveStatus(fx.borrowerA, ownerTrove);
    expect(status.toLowerCase()).toContain("active");
  });
});
