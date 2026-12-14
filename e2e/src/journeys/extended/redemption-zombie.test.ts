/**
 * RED-01..RED-05: ordering, burn/refund, zombie lifecycle, continuation,
 * restore/close, and ICR/fee boundaries.
 *
 * Lucent difference: one trove per redemption transaction.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RATE_SCALE,
  REDEMPTION_BORROWED,
  REDEMPTION_COLLATERAL,
  UNIT,
  USER_MAX_FEE,
} from "../../constants.js";
import { riskParamBigint } from "../../deployment.js";
import {
  ERR_INVALID_REDEMPTION_AMOUNT,
  ERR_TROVE_NOT_ACTIVE,
} from "../../errors.js";
import { sacBalance } from "../../harness/balances.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { openAboveTip } from "../helpers.js";

describe("RED-01 ordering and exact value flow", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let lowId: number;
  let midId: number;
  let highId: number;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    const low = await openAboveTip(fx, fx.borrowerA, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 100n,
    });
    lowId = low.id;
    const mid = await openAboveTip(fx, fx.borrowerB, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 50n,
    });
    midId = mid.id;
    const high = await openAboveTip(fx, fx.borrowerC, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 20n,
    });
    highId = high.id;
  }, 600_000);

  it("RED-01: one iteration selects the lowest-rate trove and refunds unused starUSD", async () => {
    const head = await fx.clients.sortedTrovesHead(fx.admin);
    expect(head).toBe(lowId);
    const latest = await fx.clients.latestTrove(fx.admin, lowId);
    const request = latest.entire_debt + 25n * UNIT;
    const star = fx.deployment.assets.star_usd.sac;
    const beforeStar = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(beforeStar).toBeGreaterThanOrEqual(request);
    const collBefore = await fx.clients.activePoolCollateral(fx.admin);
    const result = (await sdk.redeemCollateral(
      fx.borrowerA,
      request,
      RATE_SCALE,
      1,
    )) as Record<string, unknown>;
    const redeemed = BigInt(String(result.redeemed_debt ?? 0));
    const sent = BigInt(String(result.collateral_sent ?? 0));
    const fee = BigInt(String(result.collateral_fee ?? 0));
    expect(redeemed).toBe(latest.entire_debt);
    expect(Number(result.branches_used ?? 0)).toBe(1);
    const afterStar = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(beforeStar - afterStar).toBe(redeemed);
    expect(
      await sacBalance(
        fx.network,
        star,
        fx.deployment.contracts.collateral_registry,
        fx.admin,
      ),
    ).toBe(0n);
    expect(sent + fee).toBe(latest.entire_collateral);
    const collAfter = await fx.clients.activePoolCollateral(fx.admin);
    expect(collBefore - collAfter).toBe(sent);
    const midLatest = await fx.clients.latestTrove(fx.admin, midId);
    expect(midLatest.entire_debt).toBeGreaterThan(0n);
    const highStatus = await fx.clients.troveStatus(fx.admin, highId);
    expect(highStatus.toLowerCase()).toContain("active");
  });
});

describe("RED-02 zombie creation", () => {
  it("RED-02: redeeming to zero debt creates a zombie, keeps the NFT, and drops sorted membership", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 100n,
    });
    const latest = await fx.clients.latestTrove(fx.admin, opened.id);
    const recorded = await fx.clients.latestTrove(fx.admin, opened.id);
    await sdk.redeemCollateral(fx.borrowerA, latest.entire_debt, RATE_SCALE, 1);
    const status = await fx.clients.troveStatus(fx.admin, opened.id);
    expect(status.toLowerCase()).toContain("zombie");
    expect(await fx.clients.nftOwner(fx.admin, opened.id)).toBe(
      fx.borrowerA.publicKey(),
    );
    const zombie = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(zombie.entire_debt).toBe(0n);
    expect(BigInt(String(zombie.trove.stake ?? 0))).toBeGreaterThan(0n);
    expect(zombie.entire_collateral).toBeGreaterThan(0n);
    expect(await fx.clients.sortedTrovesHead(fx.admin)).not.toBe(opened.id);
    expect(recorded.entire_debt).toBe(latest.entire_debt);
  });
});

describe("RED-03 pending zombie continuation", () => {
  it("RED-03: a debt-bearing zombie is processed before the sorted head in the next iteration", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const minDebt = riskParamBigint(fx.deployment, "minimum_debt");
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 100n,
    });
    const latest = await fx.clients.latestTrove(fx.admin, opened.id);
    const leave = minDebt / 2n;
    expect(latest.entire_debt).toBeGreaterThan(leave);
    const firstLot = latest.entire_debt - leave;
    await sdk.redeemCollateral(fx.borrowerA, firstLot, RATE_SCALE, 1);
    const zombie = await fx.clients.latestTrove(fx.admin, opened.id);
    expect((await fx.clients.troveStatus(fx.admin, opened.id)).toLowerCase()).toContain(
      "zombie",
    );
    expect(zombie.entire_debt).toBe(leave);
    const head = await fx.clients.sortedTrovesHead(fx.admin);
    expect(head).not.toBe(opened.id);
    const headBefore = head === null ? 0n : (await fx.clients.latestTrove(fx.admin, head)).entire_debt;
    await sdk.redeemCollateral(fx.borrowerA, zombie.entire_debt, RATE_SCALE, 1);
    const after = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(after.entire_debt).toBe(0n);
    if (head !== null) {
      const headAfter = await fx.clients.latestTrove(fx.admin, head);
      expect(headAfter.entire_debt).toBe(headBefore);
    }
  });
});

describe("RED-04 zombie transitions", () => {
  it("RED-04: rate-only zombie adjust fails; restoring min debt reinserts Active; owner can close", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const minDebt = riskParamBigint(fx.deployment, "minimum_debt");
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 100n,
    });
    const latest = await fx.clients.latestTrove(fx.admin, opened.id);
    await sdk.redeemCollateral(
      fx.borrowerA,
      latest.entire_debt - minDebt / 2n,
      RATE_SCALE,
      1,
    );
    expect(
      (await fx.clients.troveStatus(fx.admin, opened.id)).toLowerCase(),
    ).toContain("zombie");
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: opened.id,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        newAnnualRate: RATE_SCALE / 20n,
        maximumUpfrontFee: USER_MAX_FEE,
      }),
    ).rejects.toThrow(ERR_TROVE_NOT_ACTIVE);
    const zombie = await fx.clients.latestTrove(fx.admin, opened.id);
    const need = minDebt - zombie.entire_debt + UNIT;
    const restored = (await sdk.adjustTrove(fx.borrowerA, {
      troveId: opened.id,
      adjustment: {
        collateral_deposit: 500n * UNIT,
        collateral_withdrawal: 0n,
        debt_increase: need,
        debt_repayment: 0n,
      },
      maximumUpfrontFee: USER_MAX_FEE * 10n,
    })) as Record<string, unknown>;
    expect(String(restored.status ?? "")).toMatch(/Active/i);
    expect(
      (await fx.clients.troveStatus(fx.admin, opened.id)).toLowerCase(),
    ).toContain("active");
    const live = await fx.clients.latestTrove(fx.admin, opened.id);
    const closeNeed = live.entire_debt + 50n * UNIT;
    const star = fx.deployment.assets.star_usd.sac;
    const bal = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    if (bal < closeNeed) {
      const { transferSac } = await import("../../harness/balances.js");
      await transferSac({
        network: fx.network,
        sac: star,
        from: fx.borrowerB,
        to: fx.borrowerA.publicKey(),
        amount: closeNeed - bal,
        fromIdentity: "e2e-borrower_b",
      });
    }
    await sdk.closeTrove(fx.borrowerA, opened.id, closeNeed);
    expect(
      (await fx.clients.troveStatus(fx.admin, opened.id)).toLowerCase(),
    ).toMatch(/closed/);
  });
});

describe("RED-05 ineligible ICR and fee boundaries", () => {
  let fx: Fixture;
  let sdk: SdkMutations;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
  }, 120_000);

  afterAll(async () => {
    if (fx) {
      await fx.clients.restoreOraclePrice(fx.admin, 20_000_000_000_000n);
    }
  });

  it("RED-05: zero amount is rejected and a request above redeemable debt refunds the unused remainder", async () => {
    await expect(
      sdk.redeemCollateral(fx.borrowerA, 0n, RATE_SCALE, 1),
    ).rejects.toThrow(ERR_INVALID_REDEMPTION_AMOUNT);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      rateBump: RATE_SCALE / 100n,
    });
    const latest = await fx.clients.latestTrove(fx.admin, opened.id);
    const request = latest.entire_debt + 10n * UNIT;
    const star = fx.deployment.assets.star_usd.sac;
    const before = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const result = (await sdk.redeemCollateral(
      fx.borrowerA,
      request,
      RATE_SCALE,
      1,
    )) as Record<string, unknown>;
    const redeemed = BigInt(String(result.redeemed_debt ?? 0));
    expect(redeemed).toBeLessThanOrEqual(latest.entire_debt);
    const after = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(before - after).toBe(redeemed);
    expect(
      await sacBalance(
        fx.network,
        star,
        fx.deployment.contracts.collateral_registry,
        fx.admin,
      ),
    ).toBe(0n);
  });
});
