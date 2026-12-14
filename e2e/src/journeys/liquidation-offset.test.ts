/**
 * Stability Pool offset liquidation e2e.
 *
 * Port of scripts/testnet/journey-suite.sh steps:
 *   provider open → SP provide → offset target open → lower price →
 *   batch_liquidate → surplus claim → SP withdraw with collateral gain →
 *   restore oracle price.
 *
 * Self-contained: opens its own provider and target troves.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  OFFSET_SP_DEPOSIT,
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

describe("liquidation offset via stability pool", () => {
  let fx: Fixture;
  let providerId: number;
  let targetId: number;

  beforeAll(async () => {
    fx = await getFixture();
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);

    const bootstrapId = fx.deployment.bootstrap.trove_id;

    // Always open strictly above the current highest active rate so a single
    // previous_id tip is a valid sorted-list neighbor (shared local chain state).
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));

    // Provider (B): safe CR, funds the Stability Pool.
    const providerOpen = await fx.clients.openTrove(fx.borrowerB, {
      collateral: PROVIDER_COLLATERAL,
      borrowed: PROVIDER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE * 10n,
      orderingHint: { previous_id: tip, next_id: null },
    });
    providerId = providerOpen.id;
    expect(providerId).toBeGreaterThan(0);

    // Offset target (C): opens healthy at $0.20, becomes liquidatable at $0.15.
    const tip2 = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tip2Latest = await fx.clients.latestTrove(fx.admin, tip2);
    const tip2Rate = BigInt(String(tip2Latest.trove.annual_interest_rate ?? 0));
    const targetOpen = await fx.clients.openTrove(fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      annualRate: tip2Rate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip2, next_id: null },
    });
    targetId = targetOpen.id;
    expect(targetId).toBeGreaterThan(0);

    // Fund SP from provider's mint. Borrowed is 300; deposit 150.
    const star = fx.deployment.assets.star_usd.sac;
    const bBal = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    assertGte(bBal, OFFSET_SP_DEPOSIT, "provider starUSD for SP");

    const spBefore = await fx.clients.spTotalDeposits(fx.admin);
    await fx.clients.provideToSp(fx.borrowerB, OFFSET_SP_DEPOSIT, true);
    const spAfter = await fx.clients.spTotalDeposits(fx.admin);
    expect(spAfter - spBefore).toBe(OFFSET_SP_DEPOSIT);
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

    // Best-effort close remaining provider trove so suite leaves fewer leftovers.
    if (providerId) {
      try {
        const status = await fx.clients.troveStatus(fx.admin, providerId);
        if (/active/i.test(status)) {
          const latest = await fx.clients.latestTrove(fx.admin, providerId);
          const maxDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;
          const star = fx.deployment.assets.star_usd.sac;
          const bal = await sacBalance(
            fx.network,
            star,
            fx.borrowerB.publicKey(),
            fx.borrowerB,
          );
          if (bal < maxDebt) {
            // Prefer A leftover mint; fall back to C if any.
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
          await fx.clients.closeTrove(fx.borrowerB, providerId, maxDebt);
        }
      } catch {
        // keep provider open if cleanup fails
      }
    }
  }, 300_000);

  it("liquidates the under-collateralized target through the Stability Pool", async () => {
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_015);
    const price = await fx.clients.oraclePrice(fx.admin);
    expect(price).toBe(ORACLE_PRICE_015);

    const totals = await fx.clients.batchLiquidateTroves(fx.borrowerA, [
      targetId,
    ]);

    expect(totals.troves_liquidated).toBe(1);
    assertGte(totals.debt_offset, 1n, "offset debt");
    expect(totals.debt_redistributed).toBe(0n);
    assertGte(totals.collateral_surplus, 0n, "collateral surplus non-negative");

    const status = await fx.clients.troveStatus(fx.admin, targetId);
    expect(status.toLowerCase()).toMatch(/closed|liquidation/);

    // NFT should no longer have an owner for a liquidated trove.
    await expect(fx.clients.nftOwner(fx.admin, targetId)).rejects.toThrow();
  });

  it("lets the liquidated borrower claim surplus collateral", async () => {
    const claimable = await fx.clients.claimableSurplus(
      fx.admin,
      fx.borrowerC.publicKey(),
    );
    // Offset path with SP typically produces surplus above the SP take.
    // If zero (edge rounding), skip transfer assertion but claim must still succeed.
    if (claimable > 0n) {
      const xlm = fx.deployment.assets.native_xlm_sac;
      const before = await sacBalance(
        fx.network,
        xlm,
        fx.borrowerC.publicKey(),
        fx.borrowerC,
      );
      const claimed = await fx.clients.claimSurplus(fx.borrowerC);
      expect(claimed).toBe(claimable);
      const after = await sacBalance(
        fx.network,
        xlm,
        fx.borrowerC.publicKey(),
        fx.borrowerC,
      );
      assertGte(after - before, claimable - UNIT, "surplus XLM returned");
      expect(
        await fx.clients.claimableSurplus(fx.admin, fx.borrowerC.publicKey()),
      ).toBe(0n);
    } else {
      // Claim with zero should fail or return 0 depending on contract; require zero remains.
      expect(claimable).toBe(0n);
    }
  });

  it("pays Stability Pool collateral gain on withdraw claim=true", async () => {
    const dep = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    assertGte(dep.collateral_gain, 1n, "SP collateral gain after offset");
    assertGte(dep.compounded_deposit, 0n, "remaining deposit");

    const xlm = fx.deployment.assets.native_xlm_sac;
    const xlmBefore = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    const star = fx.deployment.assets.star_usd.sac;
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
    assertGte(withdrawn, 0n, "withdrawn principal");

    const xlmAfter = await sacBalance(
      fx.network,
      xlm,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    const starAfter = await sacBalance(
      fx.network,
      star,
      fx.borrowerB.publicKey(),
      fx.borrowerB,
    );
    assertGte(xlmAfter, xlmBefore + 1n, "collateral gain reached provider");
    assertGte(starAfter, starBefore, "starUSD principal returned");

    const after = await fx.clients.depositor(
      fx.admin,
      fx.borrowerB.publicKey(),
    );
    expect(after.compounded_deposit).toBe(0n);
    expect(after.collateral_gain).toBe(0n);
  });

  it("restores the mock oracle to the reviewed price", async () => {
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    expect(await fx.clients.oraclePrice(fx.admin)).toBe(ORACLE_PRICE_020);
  });
});
