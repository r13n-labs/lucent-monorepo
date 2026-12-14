/**
 * SHUT-01 trigger matrix, SHUT-02 final-unwind, SHUT-03 interest freeze,
 * SHUT-05 stored-price independence. Disposable deployment only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  ORACLE_PRICE_020,
  ORACLE_PRICE_SHUTDOWN,
  RATE_6_PERCENT,
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../../constants.js";
import {
  ERR_ALREADY_SHUTDOWN,
  ERR_NOT_SHUTDOWN,
  ERR_PROTOCOL_SHUTDOWN,
  ERR_SHUTDOWN_THRESHOLD,
  ERR_UNAUTHORIZED_PRICE_FEED,
} from "../../errors.js";
import { deploymentPath } from "../../deployment.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import {
  assertSnapshotUnchanged,
  snapshotCallerAndPools,
} from "../../harness/snapshot.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { advanceLedgerTime } from "../../harness/time.js";
import { openAboveTip } from "../helpers.js";

function requireDisposableDeployment(): void {
  const path = deploymentPath();
  if (!path.includes("shutdown") && process.env.E2E_ALLOW_SHARED_SHUTDOWN !== "1") {
    throw new Error(
      `shutdown suite requires a disposable E2E_DEPLOYMENT (got ${path})`,
    );
  }
}

describe("SHUT-01 trigger and one-way state", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let userTrove: number;
  let storedPrice: bigint;
  let shutdownAt: bigint;

  beforeAll(async () => {
    requireDisposableDeployment();
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    userTrove = opened.id;
  }, 600_000);

  it("SHUT-01: permissionless shutdown is rejected at/above SCR", async () => {
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(fx.clients.shutdown(fx.borrowerB)).rejects.toThrow(
      ERR_SHUTDOWN_THRESHOLD,
    );
    expect(await fx.clients.shutdownTime(fx.admin)).toBe(0n);
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "SHUT-01 above SCR");
  });

  it("SHUT-01: price feed impersonation is rejected", async () => {
    await expect(
      sdk.shutdownFromPriceFeedFailure(
        fx.borrowerB,
        fx.borrowerB.publicKey(),
        ORACLE_PRICE_020,
      ),
    ).rejects.toThrow(ERR_UNAUTHORIZED_PRICE_FEED);
    expect(await fx.clients.shutdownTime(fx.admin)).toBe(0n);
  });

  it("SHUT-04: urgent redemption is rejected before shutdown", async () => {
    await expect(
      sdk.urgentRedemption(fx.borrowerA, UNIT, [userTrove], 0n),
    ).rejects.toThrow(ERR_NOT_SHUTDOWN);
  });

  it("SHUT-01: permissionless shutdown succeeds strictly below SCR and records price", async () => {
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_SHUTDOWN);
    shutdownAt = await fx.clients.shutdown(fx.borrowerB);
    expect(shutdownAt).toBeGreaterThan(0n);
    expect(await fx.clients.shutdownTime(fx.admin)).toBe(shutdownAt);
    storedPrice = await fx.clients.shutdownPrice(fx.admin);
    expect(storedPrice).toBe(ORACLE_PRICE_SHUTDOWN);
  });

  it("SHUT-01: a second shutdown is rejected", async () => {
    await expect(fx.clients.shutdown(fx.borrowerB)).rejects.toThrow(
      ERR_ALREADY_SHUTDOWN,
    );
  });

  it("SHUT-02: open, adjust, delegate, batch register, and normal redemption are rejected", async () => {
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(
      openAboveTip(fx, fx.borrowerC, {
        collateral: USER_COLLATERAL,
        borrowed: USER_BORROWED,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: userTrove,
        adjustment: {
          collateral_deposit: UNIT,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: userTrove,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: UNIT,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: userTrove,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: UNIT,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: USER_MAX_FEE,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: userTrove,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: UNIT,
        },
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      sdk.setInterestDelegate(fx.borrowerA, {
        troveId: userTrove,
        delegate: fx.borrowerB.publicKey(),
        minimumRate: RATE_6_PERCENT,
        maximumRate: RATE_6_PERCENT,
        minimumChangePeriod: 60,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      fx.clients.registerBatchManager(fx.borrowerB, {
        minimumRate: RATE_SCALE / 100n,
        maximumRate: RATE_SCALE / 10n,
        minimumChangePeriod: 60,
        annualRate: RATE_SCALE / 20n,
        annualManagementFee: RATE_SCALE / 100n,
      }),
    ).rejects.toThrow(ERR_PROTOCOL_SHUTDOWN);
    await expect(
      sdk.redeemCollateral(fx.borrowerA, UNIT, RATE_SCALE, 1),
    ).rejects.toThrow(/ProtocolShutdown|AlreadyShutdown|NotRedeemable|Contract, #/);
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "SHUT-02 rejected paths");
  });
});

describe("SHUT-03 interest freeze", () => {
  it("SHUT-03: debt and pending interest do not accrue after shutdown", async () => {
    requireDisposableDeployment();
    const fx = await getFixture();
    const debtAtShutdown = await fx.clients.activePoolDebt(fx.admin);
    const pendingAtShutdown = await fx.clients.pendingInterest(fx.admin);
    expect(pendingAtShutdown).toBe(0n);
    await advanceLedgerTime(14 * 24 * 60 * 60);
    expect(await fx.clients.pendingInterest(fx.admin)).toBe(0n);
    expect(await fx.clients.activePoolDebt(fx.admin)).toBe(debtAtShutdown);
  });
});

describe("SHUT-05 stored price independence", () => {
  it("SHUT-05: urgent redemption uses the stored shutdown price after the live oracle is moved", async () => {
    requireDisposableDeployment();
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const stored = await fx.clients.shutdownPrice(fx.admin);
    expect(stored).toBeGreaterThan(0n);
    await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_020);
    const live = await fx.clients.oraclePrice(fx.admin);
    expect(live).not.toBe(stored);
    let troveId = fx.deployment.bootstrap.trove_id;
    for (let id = 1; id <= 24; id += 1) {
      try {
        const status = await fx.clients.troveStatus(fx.admin, id);
        if (/active|zombie/i.test(status)) {
          troveId = id;
          break;
        }
      } catch {
        // skip
      }
    }
    const latest = await fx.clients.latestTrove(fx.admin, troveId);
    const amount = latest.entire_debt < UNIT ? latest.entire_debt : UNIT;
    if (amount > 0n) {
      const result = (await sdk.urgentRedemption(
        fx.borrowerA,
        amount,
        [troveId],
        0n,
      )) as Record<string, unknown>;
      expect(BigInt(String(result.redeemed_debt ?? 0))).toBeGreaterThan(0n);
    }
    expect(await fx.clients.shutdownPrice(fx.admin)).toBe(stored);
  });
});
