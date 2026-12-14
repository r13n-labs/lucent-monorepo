/**
 * SP-01..SP-05 on deployed Wasm. Time assertions are unconditional.
 *
 * Reference: stabilityPool.t.sol; Lucent decision 0008.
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
  SP_HONEST_DEPOSIT,
  SP_LATE_DEPOSIT,
  UNIT,
  USER_MAX_FEE,
} from "../../constants.js";
import { riskParamBigint } from "../../deployment.js";
import { ERR_NO_COLLATERAL_GAIN } from "../../errors.js";
import { sacBalance } from "../../harness/balances.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { advanceLedgerTime } from "../../harness/time.js";
import { expectedOffsettableDebt } from "../../harness/conservation.js";
import { openAboveTip } from "../helpers.js";

describe("SP-01 late depositor yield", () => {
  let fx: Fixture;
  let sdk: SdkMutations;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    await openAboveTip(fx, fx.borrowerA, {
      collateral: 9_000n * UNIT,
      borrowed: 1_200n * UNIT,
      rateBump: RATE_SCALE / 20n,
    });
    await sdk.provideToSp(fx.borrowerA, SP_HONEST_DEPOSIT, false);
    await advanceLedgerTime(30 * 24 * 60 * 60);
    expect(await fx.clients.pendingInterest(fx.admin)).toBeGreaterThan(0n);
  }, 600_000);

  it("SP-01: B receives no pre-entry yield and A keeps the historical share", async () => {
    const pendingBefore = await fx.clients.pendingInterest(fx.admin);
    expect(pendingBefore).toBeGreaterThan(0n);
    const yieldOwedBefore = await fx.clients.yieldOwed(fx.admin);
    const honestBefore = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    const star = fx.deployment.assets.star_usd.sac;
    const bBal = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    if (bBal < SP_LATE_DEPOSIT) {
      const { transferSac } = await import("../../harness/balances.js");
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerA,
        to: fx.borrowerB.publicKey(),
        amount: SP_LATE_DEPOSIT - bBal,
        fromIdentity: "e2e-borrower_a",
      });
    }
    const depositsBefore = await fx.clients.spTotalDeposits(fx.admin);
    await sdk.provideToSp(fx.borrowerB, SP_LATE_DEPOSIT, false);
    const late = await fx.clients.depositor(fx.admin, fx.borrowerB.publicKey());
    expect(late.yield_gain).toBe(0n);
    expect(late.compounded_deposit).toBe(SP_LATE_DEPOSIT);
    const honest = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    expect(honest.yield_gain).toBeGreaterThan(honestBefore.yield_gain);
    expect(await fx.clients.spTotalDeposits(fx.admin)).toBe(
      depositsBefore + SP_LATE_DEPOSIT,
    );
    const yieldOwedAfter = await fx.clients.yieldOwed(fx.admin);
    expect(yieldOwedAfter).toBeGreaterThanOrEqual(yieldOwedBefore);
  });
});

describe("SP-02 deferred collateral claim", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let stashed: bigint;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    await openAboveTip(fx, fx.borrowerA, {
      collateral: PROVIDER_COLLATERAL,
      borrowed: PROVIDER_BORROWED,
    });
    const star = fx.deployment.assets.star_usd.sac;
    const bal = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(bal).toBeGreaterThanOrEqual(OFFSET_SP_DEPOSIT);
    await sdk.provideToSp(fx.borrowerA, OFFSET_SP_DEPOSIT, true);
    await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 10n,
    });
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, 1);
    // liquidate the under-MCR target: scan recent ids for the C-owned trove
    let targetId = tip;
    for (let id = tip; id >= 1; id -= 1) {
      try {
        if ((await fx.clients.nftOwner(fx.admin, id)) === fx.borrowerC.publicKey()) {
          const status = await fx.clients.troveStatus(fx.admin, id);
          if (/active/i.test(status)) {
            targetId = id;
            break;
          }
        }
      } catch {
        // missing
      }
    }
    await sdk.batchLiquidateTroves(fx.borrowerB, [targetId]);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
  }, 600_000);

  afterAll(async () => {
    if (fx) {
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    }
  });

  it("SP-02: withdraw claim=false stashes the exact gain; later claim pays it once", async () => {
    const coll = fx.deployment.assets.native_xlm_sac;
    const before = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    expect(before.collateral_gain + before.stashed_collateral).toBeGreaterThan(
      0n,
    );
    const expectedStash = before.collateral_gain + before.stashed_collateral;
    const collBefore = await sacBalance(
      fx.network,
      coll,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const withdrawn = await sdk.withdrawFromSp(
      fx.borrowerA,
      before.compounded_deposit,
      false,
    );
    expect(withdrawn).toBe(before.compounded_deposit);
    const collAfterWithdraw = await sacBalance(
      fx.network,
      coll,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(collAfterWithdraw).toBe(collBefore);
    const stashedState = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    expect(stashedState.compounded_deposit).toBe(0n);
    expect(stashedState.stashed_collateral).toBe(expectedStash);
    expect(stashedState.collateral_gain).toBe(0n);
    stashed = stashedState.stashed_collateral;

    const paid = await sdk.claimCollateral(fx.borrowerA);
    expect(paid).toBe(stashed);
    const collAfterClaim = await sacBalance(
      fx.network,
      coll,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(collAfterClaim - collAfterWithdraw).toBe(stashed);
    const cleared = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    expect(cleared.stashed_collateral).toBe(0n);
    await expect(sdk.claimCollateral(fx.borrowerA)).rejects.toThrow(
      ERR_NO_COLLATERAL_GAIN,
    );
    const afterFail = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    expect(afterFail.stashed_collateral).toBe(0n);
    expect(
      await sacBalance(fx.network, coll, fx.borrowerA.publicKey(), fx.borrowerA),
    ).toBe(collAfterClaim);
  });
});

describe("SP-03 provide/withdraw claim matrix", () => {
  it("SP-03: claim=true pays yield; claim=false compounds it and does not double-pay", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    await advanceLedgerTime(7 * 24 * 60 * 60);
    expect(await fx.clients.pendingInterest(fx.admin)).toBeGreaterThan(0n);
    const star = fx.deployment.assets.star_usd.sac;
    let bal = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    if (bal < 2n * UNIT) {
      await openAboveTip(fx, fx.borrowerB, {
        collateral: 2_000n * UNIT,
        borrowed: 200n * UNIT,
      });
      bal = await sacBalance(
        fx.network,
        star,
        fx.borrowerB.publicKey(),
        fx.borrowerB,
      );
    }
    expect(bal).toBeGreaterThanOrEqual(2n * UNIT);
    await sdk.provideToSp(fx.borrowerB, UNIT, true);
    const afterPay = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    expect(afterPay.yield_gain).toBe(0n);
    const principal = afterPay.compounded_deposit;
    await sdk.provideToSp(fx.borrowerB, UNIT, false);
    const afterCompound = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    expect(afterCompound.yield_gain).toBe(0n);
    expect(afterCompound.compounded_deposit).toBeGreaterThanOrEqual(
      principal + UNIT,
    );
    const withdrawn = await sdk.withdrawFromSp(fx.borrowerB, UNIT, true);
    expect(withdrawn).toBe(UNIT);
    const afterWithdraw = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    expect(afterWithdraw.compounded_deposit).toBe(
      afterCompound.compounded_deposit - UNIT,
    );
    expect(afterWithdraw.yield_gain).toBe(0n);
  });
});

describe("SP-04 minimum reserve boundary", () => {
  it("SP-04: offset never consumes the reserve; remaining deposit is fully withdrawable", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const reserve = riskParamBigint(
      fx.deployment,
      "minimum_stability_pool_balance",
    );
    await openAboveTip(fx, fx.borrowerA, {
      collateral: PROVIDER_COLLATERAL,
      borrowed: PROVIDER_BORROWED,
    });
    const deposit = OFFSET_SP_DEPOSIT;
    expect(deposit).toBeGreaterThan(reserve);
    await sdk.provideToSp(fx.borrowerA, deposit, true);
    const opened = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 8n,
    });
    const liquidated = await fx.clients.latestTrove(fx.admin, opened.id);
    const deposits = await fx.clients.spTotalDeposits(fx.admin);
    const expectedOffset = expectedOffsettableDebt({
      deposits,
      reserve,
      entireDebt: liquidated.entire_debt,
    });
    const expectedRedistributed = liquidated.entire_debt - expectedOffset;
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const totals = asLiquidation(
      await sdk.batchLiquidateTroves(fx.borrowerB, [opened.id]),
    );
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    expect(totals.debt_offset + totals.debt_redistributed).toBe(
      liquidated.entire_debt,
    );
    expect(totals.debt_offset).toBe(expectedOffset);
    expect(totals.debt_redistributed).toBe(expectedRedistributed);
    const remaining = await fx.clients.spTotalDeposits(fx.admin);
    expect(remaining).toBe(deposits - totals.debt_offset);
    if (deposits > reserve) {
      expect(remaining).toBeGreaterThanOrEqual(reserve);
    }
    const dep = await fx.clients.depositor(fx.admin, fx.borrowerA.publicKey());
    const withdrawn = await sdk.withdrawFromSp(
      fx.borrowerA,
      dep.compounded_deposit,
      true,
    );
    expect(withdrawn).toBe(dep.compounded_deposit);
    expect(
      (await fx.clients.depositor(fx.admin, fx.borrowerA.publicKey()))
        .compounded_deposit,
    ).toBe(0n);
  });
});

describe("SP-05 multi-round conservation", () => {
  it("SP-05: provide A, accrue, provide B, offset, partial withdraw, provide C, offset, claim all", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    await openAboveTip(fx, fx.borrowerA, {
      collateral: 4_000n * UNIT,
      borrowed: 400n * UNIT,
    });
    await sdk.provideToSp(fx.borrowerA, 80n * UNIT, false);
    await advanceLedgerTime(14 * 24 * 60 * 60);
    expect(await fx.clients.pendingInterest(fx.admin)).toBeGreaterThan(0n);
    const star = fx.deployment.assets.star_usd.sac;
    const bNeed = 40n * UNIT;
    const bBal = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    if (bBal < bNeed) {
      const { transferSac } = await import("../../harness/balances.js");
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerA,
        to: fx.borrowerB.publicKey(),
        amount: bNeed - bBal,
        fromIdentity: "e2e-borrower_a",
      });
    }
    await sdk.provideToSp(fx.borrowerB, bNeed, false);
    expect(
      (await fx.clients.depositor(fx.admin, fx.borrowerB.publicKey())).yield_gain,
    ).toBe(0n);
    const t1 = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 7n,
    });
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    await sdk.batchLiquidateTroves(fx.borrowerB, [t1.id]);
    const aAfterOffset = await fx.clients.depositor(
      fx.admin,
      fx.borrowerA.publicKey(),
    );
    const half = aAfterOffset.compounded_deposit / 2n;
    await sdk.withdrawFromSp(fx.borrowerA, half, false);
    const cNeed = 20n * UNIT;
    const cBal = await sacBalance(
      fx.network,
      star,
      fx.borrowerC.publicKey(),
      fx.borrowerC,
    );
    if (cBal < cNeed) {
      const { transferSac } = await import("../../harness/balances.js");
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerA,
        to: fx.borrowerC.publicKey(),
        amount: cNeed - cBal,
        fromIdentity: "e2e-borrower_a",
      });
    }
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 6n,
    });
    const cBeforeProvide = await fx.clients.depositor(
      fx.admin,
      fx.borrowerC.publicKey(),
    );
    await sdk.provideToSp(fx.borrowerC, cNeed, false);
    const cAfterProvide = await fx.clients.depositor(
      fx.admin,
      fx.borrowerC.publicKey(),
    );
    if (cBeforeProvide.compounded_deposit === 0n) {
      expect(cAfterProvide.yield_gain).toBe(0n);
    }
    expect(cAfterProvide.compounded_deposit).toBe(
      cBeforeProvide.compounded_deposit + cNeed + cBeforeProvide.yield_gain,
    );
    const t2tip = await fx.clients.highestRateActiveTrove(fx.admin, 1);
    let t2 = t2tip;
    for (let id = t2tip; id >= 1; id -= 1) {
      try {
        if (
          (await fx.clients.nftOwner(fx.admin, id)) === fx.borrowerC.publicKey() &&
          /active/i.test(await fx.clients.troveStatus(fx.admin, id))
        ) {
          t2 = id;
          break;
        }
      } catch {
        // skip
      }
    }
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    await sdk.batchLiquidateTroves(fx.borrowerB, [t2]);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    for (const user of [fx.borrowerA, fx.borrowerB, fx.borrowerC]) {
      const dep = await fx.clients.depositor(fx.admin, user.publicKey());
      if (dep.compounded_deposit > 0n) {
        await sdk.withdrawFromSp(user, dep.compounded_deposit, true);
      }
      const leftover = await fx.clients.depositor(fx.admin, user.publicKey());
      if (leftover.stashed_collateral > 0n) {
        const paid = await sdk.claimCollateral(user);
        expect(paid).toBe(leftover.stashed_collateral);
      }
      const done = await fx.clients.depositor(fx.admin, user.publicKey());
      expect(done.compounded_deposit).toBe(0n);
      expect(done.stashed_collateral).toBe(0n);
      expect(done.yield_gain).toBe(0n);
      expect(done.collateral_gain).toBe(0n);
    }
    expect(await fx.clients.spTotalDeposits(fx.admin)).toBe(0n);
    expect(await fx.clients.yieldOwed(fx.admin)).toBeLessThanOrEqual(1n);
  });
});

function asLiquidation(raw: unknown): {
  debt_offset: bigint;
  debt_redistributed: bigint;
  troves_liquidated: number;
} {
  const r = raw as Record<string, unknown>;
  return {
    debt_offset: BigInt(String(r.debt_offset ?? 0)),
    debt_redistributed: BigInt(String(r.debt_redistributed ?? 0)),
    troves_liquidated: Number(r.troves_liquidated ?? 0),
  };
}
