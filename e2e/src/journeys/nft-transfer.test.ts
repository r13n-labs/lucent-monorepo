/**
 * TroveNFT transfer e2e: ownership moves with the NFT; debt/collateral stay put.
 *
 * Requires:
 *   docker compose -f e2e/docker-compose.yml up -d
 *   e2e/scripts/bootstrap-local.sh
 *   cd e2e && npm test -- nft-transfer
 *
 * Protocol behavior (TroveNFT + BorrowerOperations.on_trove_transfer):
 * - transfer(from, to, token_id) flips owner_of
 * - entire debt/collateral unchanged by the transfer alone
 * - new owner may adjust; previous owner may not
 * - interest delegate is cleared on transfer (not set here; optional query skip)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOSE_DEBT_HEADROOM,
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../constants.js";
import { ERR_NOT_AUTHORIZED_FOR_TROVE } from "../errors.js";
import { sacBalance, transferSac } from "../harness/balances.js";
import { getFixture, type Fixture } from "../harness/fixture.js";

describe("nft transfer", () => {
  let fx: Fixture;
  let bootstrapId: number;
  let troveId: number;
  let debtAtOpen: bigint;
  let principalAtOpen: bigint;
  let collAtOpen: bigint;

  beforeAll(async () => {
    fx = await getFixture();
    bootstrapId = fx.deployment.bootstrap.trove_id;
    // Ensure minting is on (mint-pause suite afterAll should restore; be safe).
    if (!(await fx.clients.mintingDebtAllowed(fx.admin))) {
      await fx.clients.unpauseMintingDebt(fx.admin);
    }
  }, 600_000);

  afterAll(async () => {
    // Best-effort close as current NFT owner (B after transfer).
    if (!fx || !troveId) {
      return;
    }
    try {
      const owner = await fx.clients.nftOwner(fx.admin, troveId);
      const closer =
        owner === fx.borrowerB.publicKey()
          ? fx.borrowerB
          : owner === fx.borrowerA.publicKey()
            ? fx.borrowerA
            : null;
      if (!closer) {
        return;
      }
      const latest = await fx.clients.latestTrove(closer, troveId);
      const maxDebt = latest.entire_debt + CLOSE_DEBT_HEADROOM;
      const star = fx.deployment.assets.star_usd.sac;
      const bal = await sacBalance(
        fx.network,
        star,
        closer.publicKey(),
        closer,
      );
      if (bal < maxDebt) {
        const donor =
          closer.publicKey() === fx.borrowerA.publicKey()
            ? fx.borrowerB
            : fx.borrowerA;
        const donorId =
          donor.publicKey() === fx.borrowerA.publicKey()
            ? "e2e-borrower_a"
            : "e2e-borrower_b";
        await transferSac({
          network: fx.network,
          sac: star,
          from: donor,
          to: closer.publicKey(),
          amount: maxDebt - bal,
          fromIdentity: donorId,
        });
      }
      await fx.clients.closeTrove(closer, troveId, maxDebt);
    } catch {
      // leave open if funding/status fails; bootstrap must still remain
    }
  }, 300_000);

  it("A opens a trove and owns the NFT", async () => {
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
    troveId = opened.id;
    expect(troveId).toBeGreaterThan(0);

    const owner = await fx.clients.nftOwner(fx.borrowerA, troveId);
    expect(owner).toBe(fx.borrowerA.publicKey());

    const latest = await fx.clients.latestTrove(fx.borrowerA, troveId);
    debtAtOpen = latest.entire_debt;
    principalAtOpen = BigInt(String(latest.trove.debt ?? latest.entire_debt));
    collAtOpen = latest.entire_collateral;
    expect(collAtOpen).toBe(USER_COLLATERAL);
  });

  it("A transfers the NFT to B; owner_of is B; debt/collateral unchanged", async () => {
    await fx.clients.transferTroveNft(
      fx.borrowerA,
      fx.borrowerB.publicKey(),
      troveId,
    );

    const owner = await fx.clients.nftOwner(fx.borrowerB, troveId);
    expect(owner).toBe(fx.borrowerB.publicKey());

    const latest = await fx.clients.latestTrove(fx.borrowerB, troveId);
    // Transfer must not move recorded principal or collateral. entire_debt may
    // tick from interest if a ledger closed between open and transfer.
    expect(latest.entire_collateral).toBe(collAtOpen);
    expect(BigInt(String(latest.trove.debt ?? 0))).toBe(principalAtOpen);
    expect(latest.entire_debt >= debtAtOpen).toBe(true);
    expect(latest.entire_debt - debtAtOpen < UNIT).toBe(true);
    expect(latest.entire_debt >= USER_BORROWED).toBe(true);
  });

  it("B can adjust_trove (small collateral deposit)", async () => {
    const deposit = 25n * UNIT;
    const before = await fx.clients.latestTrove(fx.borrowerB, troveId);
    await fx.clients.adjustTrove(fx.borrowerB, {
      troveId,
      adjustment: {
        collateral_deposit: deposit,
        collateral_withdrawal: 0n,
        debt_increase: 0n,
        debt_repayment: 0n,
      },
      maximumUpfrontFee: 0n,
      orderingHint: { previous_id: null, next_id: null },
    });
    const after = await fx.clients.latestTrove(fx.borrowerB, troveId);
    expect(after.entire_collateral).toBe(before.entire_collateral + deposit);
  });

  it("A cannot adjust after transferring the NFT", async () => {
    const before = await fx.clients.latestTrove(fx.borrowerB, troveId);
    await expect(
      fx.clients.adjustTrove(fx.borrowerA, {
        troveId,
        adjustment: {
          collateral_deposit: UNIT,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
        orderingHint: { previous_id: null, next_id: null },
      }),
    ).rejects.toThrow(ERR_NOT_AUTHORIZED_FOR_TROVE);

    const after = await fx.clients.latestTrove(fx.borrowerB, troveId);
    expect(after.entire_collateral).toBe(before.entire_collateral);
    // Principal unchanged; entire_debt may tick with interest across ledgers.
    expect(BigInt(String(after.trove.debt ?? 0))).toBe(
      BigInt(String(before.trove.debt ?? 0)),
    );
  });
});
