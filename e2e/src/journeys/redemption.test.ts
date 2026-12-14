/**
 * One-iteration redemption e2e.
 *
 * Port of scripts/testnet/journey-suite.sh normal_redemption_* steps, with the
 * Liquity/Ebisu bootstrap fee: BaseRate starts at 100% and decays with a
 * 6-hour half-life. A fresh local deploy therefore rejects a realistic max
 * fee and, if the caller opts out of the cap, burns debt with zero XLM out.
 * After the rate has decayed, the same journey delivers collateral.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  RATE_SCALE,
  REDEMPTION_AMOUNT,
  REDEMPTION_BORROWED,
  REDEMPTION_COLLATERAL,
  REDEMPTION_RATE,
  USER_MAX_FEE,
} from "../constants.js";
import { ERR_INVALID_MAXIMUM_FEE } from "../errors.js";
import {
  sacBalance,
  assertGte,
  assertLte,
  transferSac,
} from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

/** 5% — around the fee at which redemption is attractive below a $0.95 peg. */
const REDEMPTION_MAX_FEE = RATE_SCALE / 20n;

type JourneyIdentity =
  | "e2e-borrower_a"
  | "e2e-borrower_b"
  | "e2e-borrower_c";

describe("normal redemption", () => {
  let fx: Fixture;
  let targetId: number;
  let funderId: number | null = null;

  async function ensureStarUsd(
    recipient: Keypair,
    minimum: bigint,
  ): Promise<void> {
    const star = fx.deployment.assets.star_usd.sac;
    let bal = await sacBalance(
      fx.network,
      star,
      recipient.publicKey(),
      recipient,
    );
    if (bal >= minimum) {
      return;
    }

    let need = minimum - bal;
    const donors: Array<{ kp: Keypair; identity: JourneyIdentity }> = [
      { kp: fx.borrowerA, identity: "e2e-borrower_a" },
      { kp: fx.borrowerB, identity: "e2e-borrower_b" },
      { kp: fx.borrowerC, identity: "e2e-borrower_c" },
    ];
    for (const { kp, identity } of donors) {
      if (kp.publicKey() === recipient.publicKey()) {
        continue;
      }
      const donorBal = await sacBalance(
        fx.network,
        star,
        kp.publicKey(),
        kp,
      );
      if (donorBal <= 0n) {
        continue;
      }
      const send = donorBal < need ? donorBal : need;
      await transferSac({
        network: fx.network,
        sac: star,
        from: kp,
        to: recipient.publicKey(),
        amount: send,
        fromIdentity: identity,
      });
      need -= send;
      if (need <= 0n) {
        return;
      }
    }

    const bootstrapId = fx.deployment.bootstrap.trove_id;
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    const borrowed =
      need > REDEMPTION_BORROWED ? need + USER_MAX_FEE : REDEMPTION_BORROWED;
    const opened = await fx.clients.openTrove(fx.borrowerB, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE * 10n,
      orderingHint: { previous_id: tip, next_id: null },
    });
    funderId = opened.id;
    if (recipient.publicKey() === fx.borrowerB.publicKey()) {
      return;
    }
    await transferSac({
      network: fx.network,
      sac: star,
      from: fx.borrowerB,
      to: recipient.publicKey(),
      amount: need,
      fromIdentity: "e2e-borrower_b",
    });
  }

  beforeAll(async () => {
    fx = await getFixture();
    await fx.clients.restoreOraclePrice(fx.admin, fx.originalOraclePrice);

    // Redemption target at minimum rate so it sits at the head of the sorted list.
    const head = await fx.clients.sortedTrovesHead(fx.admin);
    const targetOpen = await fx.clients.openTrove(fx.borrowerC, {
      collateral: REDEMPTION_COLLATERAL,
      borrowed: REDEMPTION_BORROWED,
      annualRate: REDEMPTION_RATE,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: null, next_id: head },
    });
    targetId = targetOpen.id;
    expect(targetId).toBeGreaterThan(0);

    // Redeem amount plus close headroom so A can still fund C after the burn.
    await ensureStarUsd(
      fx.borrowerA,
      REDEMPTION_AMOUNT + CLOSE_DEBT_HEADROOM,
    );
  }, 600_000);

  afterAll(async () => {
    if (!fx) {
      return;
    }
    // Best-effort close residual target / funder.
    const closers: Array<{
      owner: typeof fx.borrowerA;
      id: number | null;
    }> = [
      { owner: fx.borrowerC, id: targetId },
      { owner: fx.borrowerB, id: funderId },
    ];
    for (const { owner, id } of closers) {
      if (!id) {
        continue;
      }
      try {
        const status = await fx.clients.troveStatus(fx.admin, id);
        if (!/active|zombie/i.test(status)) {
          continue;
        }
        const latest = await fx.clients.latestTrove(fx.admin, id);
        const maxDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;
        const star = fx.deployment.assets.star_usd.sac;
        const bal = await sacBalance(
          fx.network,
          star,
          owner.publicKey(),
          owner,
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
              to: owner.publicKey(),
              amount: maxDebt - bal,
              fromIdentity: "e2e-borrower_a",
            });
          }
        }
        await fx.clients.closeTrove(owner, id, maxDebt);
      } catch {
        // leave open
      }
    }
  }, 300_000);

  it("redeems starUSD against the lowest-rate target under the bootstrap fee schedule", async () => {
    const star = fx.deployment.assets.star_usd.sac;
    const xlm = fx.deployment.assets.native_xlm_sac;

    const starBefore = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const xlmBefore = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const targetBefore = await fx.clients.latestTrove(fx.admin, targetId);
    const quotedRate = await fx.clients.previewBranchRedemptionRate(
      fx.admin,
      xlm,
      REDEMPTION_AMOUNT,
    );

    let result;
    if (quotedRate > REDEMPTION_MAX_FEE) {
      await expect(
        fx.clients.redeemCollateral(
          fx.borrowerA,
          REDEMPTION_AMOUNT,
          REDEMPTION_MAX_FEE,
          1,
        ),
      ).rejects.toThrow(ERR_INVALID_MAXIMUM_FEE);
      expect(
        await sacBalance(fx.network, star, fx.borrowerA.publicKey(), fx.borrowerA),
      ).toBe(starBefore);
      assertLte(
        await sacBalance(fx.network, xlm, fx.borrowerA.publicKey(), fx.borrowerA),
        xlmBefore,
        "rejected redeem does not credit XLM",
      );

      result = await fx.clients.redeemCollateral(
        fx.borrowerA,
        REDEMPTION_AMOUNT,
        RATE_SCALE,
        1,
      );
      assertGte(result.redeemed_debt, 1n, "redeemed debt");
      if (quotedRate >= RATE_SCALE) {
        expect(result.collateral_sent).toBe(0n);
        assertGte(result.collateral_fee, 1n, "bootstrap collateral fee");
      } else {
        assertGte(result.collateral_sent, 1n, "collateral sent");
      }
    } else {
      result = await fx.clients.redeemCollateral(
        fx.borrowerA,
        REDEMPTION_AMOUNT,
        REDEMPTION_MAX_FEE,
        1,
      );
      assertGte(result.redeemed_debt, 1n, "redeemed debt");
      assertGte(result.collateral_sent, 1n, "collateral sent");
    }

    expect(result.branches_used).toBe(1);

    const starAfter = await sacBalance(
      fx.network,
      star,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    const xlmAfter = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerA.publicKey(),
      fx.borrowerA,
    );
    expect(starBefore - starAfter).toBe(result.redeemed_debt);
    if (result.collateral_sent === 0n) {
      // Native XLM still drops by the Soroban resource fee; no collateral credit.
      assertLte(xlmAfter, xlmBefore, "bootstrap redeem delivers no XLM");
    } else {
      assertGte(xlmAfter, xlmBefore + 1n, "redeemer received XLM");
    }

    const targetAfter = await fx.clients.latestTrove(fx.admin, targetId);
    expect(targetAfter.entire_debt < targetBefore.entire_debt).toBe(true);
  });

  it("allows the target owner to close the residual trove", async () => {
    const status = await fx.clients.troveStatus(fx.admin, targetId);
    // Partial redemption leaves Active (or Zombie if debt wiped); both closable.
    expect(status.toLowerCase()).toMatch(/active|zombie/);

    const latest = await fx.clients.latestTrove(fx.admin, targetId);
    const maxDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;
    const star = fx.deployment.assets.star_usd.sac;
    const bal = await sacBalance(
      fx.network,
      star,
      fx.borrowerC.publicKey(),
      fx.borrowerC,
    );
    if (bal < maxDebt) {
      await ensureStarUsd(fx.borrowerC, maxDebt);
    }

    await fx.clients.closeTrove(fx.borrowerC, targetId, maxDebt);
    const closed = await fx.clients.troveStatus(fx.admin, targetId);
    expect(closed.toLowerCase()).toContain("closed");
  });
});
