/**
 * LIQ-05: a stale live oracle rejects liquidation without partial mutation.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  OFFSET_TARGET_BORROWED,
  OFFSET_TARGET_COLLATERAL,
  ORACLE_PRICE_020,
  RATE_SCALE,
} from "../../constants.js";
import { ERR_STALE_PRICE } from "../../errors.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import {
  assertSnapshotUnchanged,
  snapshotCallerAndPools,
} from "../../harness/snapshot.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { advanceLedgerTime } from "../../harness/time.js";
import { openAboveTip } from "../helpers.js";

describe("LIQ-05 live oracle failure", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let targetId: number;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    const opened = await openAboveTip(fx, fx.borrowerC, {
      collateral: OFFSET_TARGET_COLLATERAL,
      borrowed: OFFSET_TARGET_BORROWED,
      rateBump: RATE_SCALE / 11n,
    });
    targetId = opened.id;
    await advanceLedgerTime(30 * 24 * 60 * 60 + 1);
  }, 600_000);

  afterAll(async () => {
    if (fx) {
      await fx.clients.restoreOraclePrice(fx.admin, ORACLE_PRICE_020);
    }
  });

  it("LIQ-05: stale price rejects liquidation and leaves pools unchanged", async () => {
    await expect(fx.clients.oraclePrice(fx.admin)).rejects.toThrow(ERR_STALE_PRICE);
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerC.publicKey(),
    });
    const statusBefore = await fx.clients.troveStatus(fx.admin, targetId);
    await expect(
      sdk.batchLiquidateTroves(fx.borrowerB, [targetId]),
    ).rejects.toThrow(/StalePrice|InvalidPriceFeedPrice|Contract, #15/);
    expect(await fx.clients.troveStatus(fx.admin, targetId)).toBe(statusBefore);
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerC.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "LIQ-05 stale oracle");
  });
});
