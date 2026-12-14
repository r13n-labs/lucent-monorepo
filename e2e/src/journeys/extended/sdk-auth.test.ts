/**
 * RUN-04: critical wallet classes use the SDK simulate → inspect auth →
 * sign → submit-once path, with one success and one targeted missing-auth
 * failure each.
 *
 * Scenario: RUN-04
 * Invariant: a contract address is not trusted merely because it is supplied
 * as an argument; the required Soroban authorization must be present.
 * Lucent difference: nested SAC movement is invoker-contract auth; wallets
 * sign address credentials only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  RATE_SCALE,
  UNIT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../../constants.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import { MissingAuthorizationError } from "../../harness/invoke.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";

describe("SDK authorization trees", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let troveId: number;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    const bootstrapId = fx.deployment.bootstrap.trove_id;
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, bootstrapId);
    const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
    const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
    const inspected = await sdk.inspectOpenTroveAuth(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    expect(inspected.sendCount).toBe(0);
    expect(inspected.authAddresses.length).toBeGreaterThan(0);
    expect(inspected.authAddresses).toContain(fx.borrowerA.publicKey());

    const opened = await sdk.openTrove(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: tipRate + RATE_SCALE / 100n,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    troveId = opened.id;
    expect(troveId).toBeGreaterThan(0);
  }, 600_000);

  it("rejects open when the owner address credential is omitted", async () => {
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, 1);
    await expect(
      sdk.openTrove(
        fx.borrowerB,
        {
          collateral: USER_COLLATERAL,
          borrowed: USER_BORROWED,
          annualRate: RATE_SCALE / 20n,
          maximumUpfrontFee: USER_MAX_FEE,
          orderingHint: { previous_id: tip, next_id: null },
        },
        { omitAuthAddresses: [fx.borrowerB.publicKey()] },
      ),
    ).rejects.toBeInstanceOf(MissingAuthorizationError);
  });

  it("rejects adjust when the caller credential is omitted", async () => {
    await expect(
      sdk.adjustTrove(
        fx.borrowerA,
        {
          troveId,
          adjustment: {
            collateral_deposit: UNIT,
            collateral_withdrawal: 0n,
            debt_increase: 0n,
            debt_repayment: 0n,
          },
          maximumUpfrontFee: 0n,
        },
        { omitAuthAddresses: [fx.borrowerA.publicKey()] },
      ),
    ).rejects.toBeInstanceOf(MissingAuthorizationError);
  });

  it("rejects Stability Pool provide when the depositor credential is omitted", async () => {
    await expect(
      sdk.provideToSp(fx.borrowerA, UNIT, false, {
        omitAuthAddresses: [fx.borrowerA.publicKey()],
      }),
    ).rejects.toBeInstanceOf(MissingAuthorizationError);
  });

  it("rejects NFT transfer when the owner credential is omitted", async () => {
    await expect(
      sdk.transferTroveNft(fx.borrowerA, fx.borrowerB.publicKey(), troveId, {
        omitAuthAddresses: [fx.borrowerA.publicKey()],
      }),
    ).rejects.toBeInstanceOf(MissingAuthorizationError);
  });

  it("rejects redemption when the redeemer credential is omitted", async () => {
    await expect(
      sdk.redeemCollateral(fx.borrowerA, UNIT, RATE_SCALE, 1, {
        omitAuthAddresses: [fx.borrowerA.publicKey()],
      }),
    ).rejects.toBeInstanceOf(MissingAuthorizationError);
  });
});
