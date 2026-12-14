/**
 * SHUT-04: urgent redemption rejected before shutdown; available after.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  ORACLE_PRICE_SHUTDOWN,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
} from "../../constants.js";
import { ERR_NOT_SHUTDOWN } from "../../errors.js";
import { deploymentPath } from "../../deployment.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { openAboveTip } from "../helpers.js";

describe("SHUT-04 urgent redemption", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let troveId: number;

  beforeAll(async () => {
    const path = deploymentPath();
    if (!path.includes("shutdown") && process.env.E2E_ALLOW_SHARED_SHUTDOWN !== "1") {
      throw new Error(
        `shutdown suite requires a disposable E2E_DEPLOYMENT (got ${path})`,
      );
    }
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    const opened = await openAboveTip(fx, fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
    });
    troveId = opened.id;
  }, 600_000);

  it("SHUT-04: urgent redemption is rejected before shutdown", async () => {
    if ((await fx.clients.shutdownTime(fx.admin)) === 0n) {
      await expect(
        sdk.urgentRedemption(fx.borrowerA, UNIT, [troveId], 0n),
      ).rejects.toThrow(ERR_NOT_SHUTDOWN);
    }
  });

  it("SHUT-04: after shutdown, a positive amount redeems against the stored price", async () => {
    if ((await fx.clients.shutdownTime(fx.admin)) === 0n) {
      await fx.clients.setOraclePrice(fx.admin, ORACLE_PRICE_SHUTDOWN);
      await fx.clients.shutdown(fx.borrowerB);
    }
    const latest = await fx.clients.latestTrove(fx.admin, troveId);
    const amount = latest.entire_debt > UNIT ? UNIT : latest.entire_debt;
    expect(amount).toBeGreaterThan(0n);
    const result = (await sdk.urgentRedemption(
      fx.borrowerA,
      amount,
      [troveId],
      0n,
    )) as Record<string, unknown>;
    const redeemed = BigInt(String(result.redeemed_debt ?? 0));
    expect(redeemed).toBeGreaterThan(0n);
    expect(redeemed).toBeLessThanOrEqual(amount);
    expect(await fx.clients.shutdownTime(fx.admin)).toBeGreaterThan(0n);
  });
});
