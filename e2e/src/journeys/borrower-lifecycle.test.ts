/**
 * Borrower lifecycle e2e against a locally bootstrapped Lucent branch.
 *
 * Requires:
 *   docker compose -f e2e/docker-compose.yml up -d
 *   e2e/scripts/bootstrap-local.sh
 *   cd e2e && npm test -- borrower-lifecycle
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  RATE_SCALE,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_COLLATERAL_WITHDRAW,
  USER_DEBT_INCREASE,
  USER_DEBT_REPAY,
  USER_MAX_FEE,
} from "../constants.js";
import { ERR_UPFRONT_FEE_TOO_HIGH } from "../errors.js";
import { sacBalance, assertGte, assertLte } from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";
import { transferSac } from "../harness/balances.js";

/** Highest-rate active trove other than `excludeId` (sorted-list tip after remove). */
async function highestRateActiveExcluding(
  fx: Fixture,
  excludeId: number,
  fallbackId: number,
): Promise<number> {
  let bestId = fallbackId;
  let bestRate = -1n;
  for (let id = 1; id <= 32; id += 1) {
    if (id === excludeId) {
      continue;
    }
    try {
      const status = await fx.clients.troveStatus(fx.admin, id);
      if (!/active|zombie/i.test(status)) {
        continue;
      }
      const latest = await fx.clients.latestTrove(fx.admin, id);
      const rate = BigInt(String(latest.trove.annual_interest_rate ?? 0));
      if (rate >= bestRate) {
        bestRate = rate;
        bestId = id;
      }
    } catch {
      // missing id
    }
  }
  return bestId;
}

describe("borrower lifecycle", () => {
  let fx: Fixture;
  let troveA: number;
  let troveB: number;
  let bootstrapId: number;

  beforeAll(async () => {
    fx = await getFixture();
    bootstrapId = fx.deployment.bootstrap.trove_id;
    const count = await fx.clients.activeCount(fx.admin);
    expect(count).toBeGreaterThanOrEqual(1);
  }, 600_000);

  it("opens a user trove and mints exact starUSD", async () => {
    const xlm = fx.deployment.assets.native_xlm_sac;
    const star = fx.deployment.assets.star_usd.sac;
    const xlmBefore = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const starBefore = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );

    // Always open strictly above the current highest active rate so a single
    // previous_id tip is a valid sorted-list neighbor.
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    const openRate = tipRate + RATE_SCALE / 100n; // +1% absolute
    const opened = await fx.clients.openTrove(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: openRate,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    troveA = opened.id;
    expect(troveA).toBeGreaterThan(0);

    const owner = await fx.clients.nftOwner(fx.borrowerA, troveA);
    expect(owner).toBe(fx.borrowerA.publicKey());

    const starAfter = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(starAfter - starBefore).toBe(USER_BORROWED);

    const xlmAfter = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    assertGte(xlmBefore - xlmAfter, USER_COLLATERAL, "xlm spent on open");

    const latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    assertGte(latest.entire_debt, USER_BORROWED, "debt lower bound");
    assertLte(
      latest.entire_debt,
      USER_BORROWED + USER_MAX_FEE,
      "debt upper bound",
    );
    expect(latest.entire_collateral).toBe(USER_COLLATERAL);
  });

  it("deposits and withdraws collateral", async () => {
    const xlm = fx.deployment.assets.native_xlm_sac;
    const deposit = 50n * 10_000_000n;
    const before = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );

    // Collateral-only adjusts do not re-order the sorted list; empty hints match
    // the testnet smoke path.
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

    let latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(latest.entire_collateral).toBe(USER_COLLATERAL + deposit);

    await fx.clients.adjustTrove(fx.borrowerA, {
      troveId: troveA,
      adjustment: {
        collateral_deposit: 0n,
        collateral_withdrawal: USER_COLLATERAL_WITHDRAW,
        debt_increase: 0n,
        debt_repayment: 0n,
      },
      maximumUpfrontFee: 0n,
      orderingHint: { previous_id: null, next_id: null },
    });

    latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(latest.entire_collateral).toBe(
      USER_COLLATERAL + deposit - USER_COLLATERAL_WITHDRAW,
    );

    const after = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    // Net XLM change ≈ -deposit + withdraw
    const expectedNet = USER_COLLATERAL_WITHDRAW - deposit;
    const actualNet = after - before;
    // Allow 1 UNIT of fee/dust slack.
    const slack = 10_000_000n;
    expect(actualNet >= expectedNet - slack && actualNet <= expectedNet + slack).toBe(
      true,
    );
  });

  it("increases and repays debt", async () => {
    const star = fx.deployment.assets.star_usd.sac;
    const beforeDebt = (await fx.clients.latestTrove(fx.borrowerA, troveA))
      .entire_debt;
    const starBefore = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );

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

    let latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    assertGte(latest.entire_debt, beforeDebt + USER_DEBT_INCREASE, "debt increased");

    const starMid = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    assertGte(starMid - starBefore, USER_DEBT_INCREASE, "received mint");

    await fx.clients.adjustTrove(fx.borrowerA, {
      troveId: troveA,
      adjustment: {
        collateral_deposit: 0n,
        collateral_withdrawal: 0n,
        debt_increase: 0n,
        debt_repayment: USER_DEBT_REPAY,
      },
      maximumUpfrontFee: 0n,
      orderingHint: { previous_id: null, next_id: null },
    });

    latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(latest.entire_debt < beforeDebt + USER_DEBT_INCREASE + USER_MAX_FEE).toBe(
      true,
    );
  });

  it("owner rate change inside cooldown succeeds and charges the anti-gaming fee", async () => {
    // Owners are not hard-rejected by rate_change_cooldown (that is
    // RateChangeTooSoon for delegates / some batch paths — covered in
    // interest-delegate). Inside the cooldown window a rate-only adjust is
    // allowed and quotes an upfront fee on the entire debt.
    const before = await fx.clients.latestTrove(fx.borrowerA, troveA);
    const beforeRate = BigInt(String(before.trove.annual_interest_rate));
    const beforePrincipal = BigInt(String(before.trove.debt ?? 0));
    const newRate = beforeRate + RATE_SCALE / 100n;

    // Fee is computed before reinsert; a zero cap must fail closed and proves
    // the cooldown anti-gaming fee is non-zero without needing a valid hint.
    await expect(
      fx.clients.adjustTrove(fx.borrowerA, {
        troveId: troveA,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        newAnnualRate: newRate,
        maximumUpfrontFee: 0n,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_UPFRONT_FEE_TOO_HIGH);

    // Rate increase that keeps this trove as the high tip: after reinsert
    // removes it, previous_id is the highest remaining active rate.
    const previousId = await highestRateActiveExcluding(
      fx,
      troveA,
      bootstrapId,
    );
    await fx.clients.adjustTrove(fx.borrowerA, {
      troveId: troveA,
      adjustment: {
        collateral_deposit: 0n,
        collateral_withdrawal: 0n,
        debt_increase: 0n,
        debt_repayment: 0n,
      },
      newAnnualRate: newRate,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: previousId, next_id: null },
    });

    const latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    expect(BigInt(String(latest.trove.annual_interest_rate))).toBe(newRate);
    // Recorded principal must include the upfront fee (not interest-only tick).
    const afterPrincipal = BigInt(String(latest.trove.debt ?? 0));
    expect(afterPrincipal > beforePrincipal).toBe(true);
    // Fee on ~100 starUSD × ~avg rate × 7d is material; dust interest is not.
    assertGte(
      afterPrincipal - beforePrincipal,
      100_000n,
      "cooldown rate-change upfront fee",
    );
    expect(latest.entire_collateral).toBe(before.entire_collateral);
  });

  it("opens a second borrower trove so the first can close", async () => {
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
    troveB = opened.id;
    expect(troveB).toBeGreaterThan(0);
    const owner = await fx.clients.nftOwner(fx.borrowerB, troveB);
    expect(owner).toBe(fx.borrowerB.publicKey());
  });

  it("closes the first user trove and returns collateral", async () => {
    const xlm = fx.deployment.assets.native_xlm_sac;
    const star = fx.deployment.assets.star_usd.sac;
    const latest = await fx.clients.latestTrove(fx.borrowerA, troveA);
    const maximumDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;

    const starBal = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    if (starBal < maximumDebt) {
      // Fund shortfall from borrower B.
      const shortfall = maximumDebt - starBal;
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerB,
        to: fx.borrowerA.publicKey(),
        amount: shortfall,
        fromIdentity: "e2e-borrower_b",
      });
    }

    const xlmBefore = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const collBefore = latest.entire_collateral;

    await fx.clients.closeTrove(fx.borrowerA, troveA, maximumDebt);

    const status = await fx.clients.troveStatus(fx.borrowerA, troveA);
    expect(status.toLowerCase()).toContain("closed");

    const xlmAfter = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    assertGte(xlmAfter - xlmBefore, collBefore - 10_000_000n, "collateral returned");

    // Bootstrap + B still active.
    const count = await fx.clients.activeCount(fx.admin);
    expect(count).toBeGreaterThanOrEqual(2);
  });
});
