/**
 * Stability Pool e2e: provide / withdraw / claim paths (time-independent).
 *
 * Yield fairness, late-depositor checkpoint, and deferred collateral claim
 * live in `src/journeys/time/` (SP-01..SP-05) and fail if ledger time cannot
 * advance.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  RATE_SCALE,
  SP_HONEST_DEPOSIT,
  SP_LATE_DEPOSIT,
  USER_MAX_FEE,
} from "../constants.js";
import { sacBalance, assertGte } from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";


describe("stability pool", () => {
  let fx: Fixture;
  let bootstrapId: number;

  beforeAll(async () => {
    fx = await getFixture();
    bootstrapId = fx.deployment.bootstrap.trove_id;

    // Ensure A has starUSD to deposit: open a trove if needed.
    const star = fx.deployment.assets.star_usd.sac;
    let bal = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    // Prefer reusing starUSD left from the borrower-lifecycle journey when
    // present. Only open a fresh, safely collateralized trove if needed.
    // At $0.20/XLM mock price, use 9_000 XLM / 1_100 starUSD (≈164% CR).
    // Local Friendbot funds about 10_000 XLM, so keep enough XLM for the
    // account reserve and transaction fees when this suite runs on its own.
    // Rate is set above typical journey rates so a single previous_id tip works
    // even when earlier suites left other active troves on the branch.
    if (bal < SP_HONEST_DEPOSIT + SP_LATE_DEPOSIT) {
      // Borrow enough for honest + late deposits (100 + 900) with margin.
      const borrowed = 1_100n * 10_000_000n;
      const tip = await fx.clients.highestRateActiveTrove(
        fx.admin,
        bootstrapId,
      );
      const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
      const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
      // 9_000 XLM * $0.20 = $1_800 against 1_100 debt ≈ 164% CR.
      const opened = await fx.clients.openTrove(fx.borrowerA, {
        collateral: 9_000n * 10_000_000n,
        borrowed,
        annualRate: tipRate + RATE_SCALE / 50n, // +2%
        maximumUpfrontFee: USER_MAX_FEE * 10n,
        orderingHint: { previous_id: tip, next_id: null },
      });
      expect(opened.id).toBeGreaterThan(0);
      bal = await sacBalance(
        fx.network,
        star,
        fx.borrowerA.publicKey(),
        fx.borrowerA,
      );
    }
    // Fund B from A for the late deposit.
    const bBal = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    if (bBal < SP_LATE_DEPOSIT) {
      const { transferSac } = await import("../harness/balances.js");
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerA,
        to: fx.borrowerB.publicKey(),
        amount: SP_LATE_DEPOSIT - bBal,
        fromIdentity: "e2e-borrower_a",
      });
    }
  }, 600_000);

  it("accepts an honest provide", async () => {
    const before = await fx.clients.spTotalDeposits(fx.admin);
    await fx.clients.provideToSp(fx.borrowerA, SP_HONEST_DEPOSIT, false);
    const after = await fx.clients.spTotalDeposits(fx.admin);
    expect(after - before).toBe(SP_HONEST_DEPOSIT);

    const dep = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    assertGte(dep.compounded_deposit, SP_HONEST_DEPOSIT, "honest deposit");
  });

  it("accepts a late provide without asserting time-dependent yield", async () => {
    await fx.clients.provideToSp(fx.borrowerB, SP_LATE_DEPOSIT, false);

    const late = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    assertGte(late.compounded_deposit, SP_LATE_DEPOSIT, "late deposit");
  });

  it("withdraws with claim=false (compound path)", async () => {
    const before = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    // Zero withdrawal amount compounds claim=false yield into deposit.
    const withdrawn = await fx.clients.withdrawFromSp(fx.borrowerA, 0n, false);
    expect(withdrawn).toBe(0n);
    const after = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    // Yield should be zeroed after compound; deposit not below prior principal.
    expect(after.yield_gain).toBe(0n);
    assertGte(
      after.compounded_deposit,
      before.compounded_deposit - before.yield_gain,
      "compounded deposit",
    );
  });

  it("withdraws principal with claim=true", async () => {
    const star = fx.deployment.assets.star_usd.sac;
    const dep = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    const starBefore = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );

    const withdrawn = await fx.clients.withdrawFromSp(
      fx.borrowerB,
      dep.compounded_deposit,
      true,
    );
    assertGte(withdrawn, 0n, "withdrawn amount");

    const starAfter = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    assertGte(starAfter, starBefore, "starUSD returned");

    const after = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    expect(after.compounded_deposit).toBe(0n);
    expect(after.yield_gain).toBe(0n);
  });
});
