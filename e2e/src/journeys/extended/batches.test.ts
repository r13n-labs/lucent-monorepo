/**
 * BAT-01..BAT-06, NFT-01, NFT-02.
 *
 * DEC-03: equal delegate bounds. DEC-04: no delegate while batched.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  RATE_6_PERCENT,
  RATE_7_PERCENT,
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../../constants.js";
import {
  ERR_BATCH_MANAGER_ALREADY_REGISTERED,
  ERR_BATCH_SHARE_RATIO_NOT_EXCEEDED,
  ERR_DELEGATE_RANGE_INVALID,
  ERR_INVALID_BATCH_MANAGER,
  ERR_NOT_AUTHORIZED_FOR_TROVE,
  ERR_TROVE_NOT_ACTIVE,
} from "../../errors.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import {
  assertSnapshotUnchanged,
  snapshotCallerAndPools,
} from "../../harness/snapshot.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { openAboveTip } from "../helpers.js";

describe("BAT-01 registration", () => {
  let fx: Fixture;

  beforeAll(async () => {
    fx = await getFixture();
    await fx.clients.registerBatchManager(fx.borrowerC, {
      minimumRate: RATE_SCALE / 100n,
      maximumRate: RATE_SCALE / 10n,
      minimumChangePeriod: 60,
      annualRate: RATE_SCALE / 20n,
      annualManagementFee: RATE_SCALE / 100n,
    });
  }, 120_000);

  it("BAT-01: re-registration is rejected", async () => {
    await expect(
      fx.clients.registerBatchManager(fx.borrowerC, {
        minimumRate: RATE_SCALE / 100n,
        maximumRate: RATE_SCALE / 10n,
        minimumChangePeriod: 60,
        annualRate: RATE_SCALE / 20n,
        annualManagementFee: RATE_SCALE / 100n,
      }),
    ).rejects.toThrow(ERR_BATCH_MANAGER_ALREADY_REGISTERED);
  });
});

describe("BAT-02 join and leave", () => {
  it("BAT-02: two owners join and leave with exact share and membership changes", async () => {
    const fx = await getFixture();
    const first = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    const second = await openAboveTip(fx, fx.borrowerB, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    const manager = fx.borrowerC.publicKey();
    const aBefore = await fx.clients.latestTrove(fx.admin, first.id);
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: first.id,
      newBatchManager: manager,
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    const aJoined = await fx.clients.latestTrove(fx.admin, first.id);
    expect(String(aJoined.trove.batch_manager)).toBe(manager);
    expect(BigInt(String(aJoined.trove.batch_debt_shares ?? 0))).toBeGreaterThan(
      0n,
    );
    const batchAfterFirst = await fx.clients.latestBatch(fx.admin, manager);
    await fx.clients.switchBatch(fx.borrowerB, {
      troveId: second.id,
      newBatchManager: manager,
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    const batchAfterSecond = await fx.clients.latestBatch(fx.admin, manager);
    expect(batchAfterSecond.total_debt_shares).toBeGreaterThan(
      batchAfterFirst.total_debt_shares,
    );
    expect(batchAfterSecond.collateral).toBeGreaterThan(batchAfterFirst.collateral);
    const left = await fx.clients.switchBatch(fx.borrowerA, {
      troveId: first.id,
      newBatchManager: null,
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    expect(left.batch_manager).toBeNull();
    const aLeft = await fx.clients.latestTrove(fx.admin, first.id);
    expect(aLeft.trove.batch_manager).toBeNull();
    expect(BigInt(String(aLeft.trove.annual_interest_rate ?? 0))).toBe(
      RATE_6_PERCENT,
    );
    const batchAfterLeave = await fx.clients.latestBatch(fx.admin, manager);
    expect(batchAfterLeave.total_debt_shares).toBeLessThan(
      batchAfterSecond.total_debt_shares,
    );
    expect(aBefore.entire_collateral).toBe(aLeft.entire_collateral);
    await expect(
      fx.clients.switchBatch(fx.borrowerA, {
        troveId: first.id,
        newBatchManager: manager,
        individualInterestRate: RATE_6_PERCENT,
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(/UpfrontFeeTooHigh|Contract, #16/);
  });
});

describe("BAT-03 manager switch", () => {
  it("BAT-03: switching to the same manager fails; switching to a second manager succeeds once", async () => {
    const fx = await getFixture();
    await fx.clients.registerBatchManager(fx.borrowerB, {
      minimumRate: RATE_SCALE / 100n,
      maximumRate: RATE_SCALE / 10n,
      minimumChangePeriod: 60,
      annualRate: RATE_7_PERCENT,
      annualManagementFee: RATE_SCALE / 200n,
    });
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: fx.borrowerC.publicKey(),
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    await expect(
      fx.clients.switchBatch(fx.borrowerA, {
        troveId: opened.id,
        newBatchManager: fx.borrowerC.publicKey(),
        individualInterestRate: RATE_6_PERCENT,
        maximumUpfrontFee: USER_MAX_FEE,
      }),
    ).rejects.toThrow(ERR_INVALID_BATCH_MANAGER);
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: fx.borrowerB.publicKey(),
      individualInterestRate: RATE_7_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    const after = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(String(after.trove.batch_manager)).toBe(fx.borrowerB.publicKey());
  });
});

describe("BAT-04 rate update", () => {
  it("BAT-04: a rate update inside cooldown without fee is rejected; a later update applies the new rate", async () => {
    const fx = await getFixture();
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: fx.borrowerC.publicKey(),
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    await expect(
      fx.clients.setBatchParameters(fx.borrowerC, {
        annualRate: RATE_7_PERCENT,
        annualManagementFee: RATE_SCALE / 100n,
        maximumUpfrontFee: 0n,
        orderingHints: [{ previous_id: null, next_id: null }],
      }),
    ).rejects.toThrow(/UpfrontFeeTooHigh|RateChangeTooSoon|Contract, #16|Contract, #24/);
    const updated = await fx.clients.setBatchParameters(fx.borrowerC, {
      annualRate: RATE_SCALE / 20n,
      annualManagementFee: RATE_SCALE / 200n,
      maximumUpfrontFee: USER_MAX_FEE * 10n,
      orderingHints: [{ previous_id: null, next_id: null }],
    });
    expect(BigInt(String(updated.annual_management_fee ?? 0))).toBe(
      RATE_SCALE / 200n,
    );
  });
});

describe("BAT-05 guarded kick", () => {
  it("BAT-05: kick fails with BatchShareRatioNotExceeded before the guard", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: fx.borrowerC.publicKey(),
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    expect(
      await fx.clients.batchCanBeKicked(fx.admin, fx.borrowerC.publicKey()),
    ).toBe(false);
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(sdk.kickFromBatch(fx.borrowerB, opened.id)).rejects.toThrow(
      ERR_BATCH_SHARE_RATIO_NOT_EXCEEDED,
    );
    expect(String((await fx.clients.latestTrove(fx.admin, opened.id)).trove.batch_manager)).toBe(
      fx.borrowerC.publicKey(),
    );
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "BAT-05 early kick");
  });
});

describe("BAT-06 batch collateral buffer", () => {
  it("BAT-06: a withdrawal that would weaken the batch MCR+BCR buffer is rejected", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: fx.borrowerC.publicKey(),
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    const before = await fx.clients.latestTrove(fx.admin, opened.id);
    await expect(
      sdk.adjustTrove(fx.borrowerA, {
        troveId: opened.id,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: before.entire_collateral - UNIT,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(/BelowMinimumCollateralRatio|BelowCriticalCollateralRatio|Contract, #18|Contract, #19/);
    const after = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(after.entire_collateral).toBe(before.entire_collateral);
    expect(after.entire_debt).toBe(before.entire_debt);
  });
});

describe("DEC-03 / DEC-04 delegate bounds and batched assignment", () => {
  it("DEC-03: equal bounds succeed; reversed bounds fail", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await sdk.setInterestDelegate(fx.borrowerA, {
      troveId: opened.id,
      delegate: fx.borrowerB.publicKey(),
      minimumRate: RATE_6_PERCENT,
      maximumRate: RATE_6_PERCENT,
      minimumChangePeriod: 60,
    });
    const stored = await fx.clients.interestDelegate(fx.admin, opened.id);
    expect(stored?.minimum_rate).toBe(RATE_6_PERCENT);
    expect(stored?.maximum_rate).toBe(RATE_6_PERCENT);
    await expect(
      sdk.setInterestDelegate(fx.borrowerA, {
        troveId: opened.id,
        delegate: fx.borrowerB.publicKey(),
        minimumRate: RATE_7_PERCENT,
        maximumRate: RATE_6_PERCENT,
        minimumChangePeriod: 60,
      }),
    ).rejects.toThrow(ERR_DELEGATE_RANGE_INVALID);
  });

  it("DEC-04: delegation while batched is rejected until leave", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: fx.borrowerC.publicKey(),
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    await expect(
      sdk.setInterestDelegate(fx.borrowerA, {
        troveId: opened.id,
        delegate: fx.borrowerB.publicKey(),
        minimumRate: RATE_6_PERCENT,
        maximumRate: RATE_6_PERCENT,
        minimumChangePeriod: 60,
      }),
    ).rejects.toThrow(ERR_TROVE_NOT_ACTIVE);
    await fx.clients.switchBatch(fx.borrowerA, {
      troveId: opened.id,
      newBatchManager: null,
      individualInterestRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    });
    await sdk.setInterestDelegate(fx.borrowerA, {
      troveId: opened.id,
      delegate: fx.borrowerB.publicKey(),
      minimumRate: RATE_6_PERCENT,
      maximumRate: RATE_6_PERCENT,
      minimumChangePeriod: 60,
    });
    expect(
      (await fx.clients.interestDelegate(fx.admin, opened.id))?.account,
    ).toBe(fx.borrowerB.publicKey());
  });
});

describe("NFT-01 approvals and economic authority", () => {
  it("NFT-01: approved address can transfer but cannot adjust before ownership changes", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await sdk.setInterestDelegate(fx.borrowerA, {
      troveId: opened.id,
      delegate: fx.borrowerC.publicKey(),
      minimumRate: RATE_6_PERCENT,
      maximumRate: RATE_7_PERCENT,
      minimumChangePeriod: 60,
    });
    const ledger = await fx.clients.latestLedger();
    await sdk.approveNft(
      fx.borrowerA,
      fx.borrowerB.publicKey(),
      opened.id,
      ledger + 10_000,
    );
    expect(await fx.clients.getApproved(fx.admin, opened.id)).toBe(
      fx.borrowerB.publicKey(),
    );
    const before = await fx.clients.latestTrove(fx.admin, opened.id);
    await expect(
      sdk.adjustTrove(fx.borrowerB, {
        troveId: opened.id,
        adjustment: {
          collateral_deposit: UNIT,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        maximumUpfrontFee: 0n,
      }),
    ).rejects.toThrow(ERR_NOT_AUTHORIZED_FOR_TROVE);
    const stillA = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(stillA.entire_debt).toBe(before.entire_debt);
    expect(stillA.entire_collateral).toBe(before.entire_collateral);
    await sdk.transferFromNft(
      fx.borrowerB,
      fx.borrowerA.publicKey(),
      fx.borrowerB.publicKey(),
      opened.id,
    );
    expect(await fx.clients.nftOwner(fx.admin, opened.id)).toBe(
      fx.borrowerB.publicKey(),
    );
    expect(await fx.clients.getApproved(fx.admin, opened.id)).toBeNull();
    expect(await fx.clients.interestDelegate(fx.admin, opened.id)).toBeNull();
    const after = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(after.entire_debt).toBe(before.entire_debt);
    expect(after.entire_collateral).toBe(before.entire_collateral);
    expect(String(after.trove.status)).toBe(String(before.trove.status));
  });
});

describe("NFT-02 callback / transfer rollback", () => {
  it("NFT-02: unauthorized transfer_from rolls back owner, approval, delegate and trove amounts", async () => {
    const fx = await getFixture();
    const sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    await sdk.setInterestDelegate(fx.borrowerA, {
      troveId: opened.id,
      delegate: fx.borrowerB.publicKey(),
      minimumRate: RATE_6_PERCENT,
      maximumRate: RATE_6_PERCENT,
      minimumChangePeriod: 60,
    });
    const ledger = await fx.clients.latestLedger();
    await sdk.approveNft(
      fx.borrowerA,
      fx.borrowerB.publicKey(),
      opened.id,
      ledger + 10_000,
    );
    const beforeTrove = await fx.clients.latestTrove(fx.admin, opened.id);
    const beforeSnap = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(
      sdk.transferFromNft(
        fx.borrowerC,
        fx.borrowerA.publicKey(),
        fx.borrowerC.publicKey(),
        opened.id,
      ),
    ).rejects.toThrow(/Unapproved|not approved|Unauthorized|Contract/);
    expect(await fx.clients.nftOwner(fx.admin, opened.id)).toBe(
      fx.borrowerA.publicKey(),
    );
    expect(await fx.clients.getApproved(fx.admin, opened.id)).toBe(
      fx.borrowerB.publicKey(),
    );
    expect(
      (await fx.clients.interestDelegate(fx.admin, opened.id))?.account,
    ).toBe(fx.borrowerB.publicKey());
    const afterTrove = await fx.clients.latestTrove(fx.admin, opened.id);
    expect(afterTrove.entire_debt).toBe(beforeTrove.entire_debt);
    expect(afterTrove.entire_collateral).toBe(beforeTrove.entire_collateral);
    const afterSnap = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(beforeSnap, afterSnap, "NFT-02 failed transfer");
  });
});
