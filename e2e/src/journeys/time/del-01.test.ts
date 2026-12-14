/**
 * DEL-01: interest-delegate cooldown uses ledger time, not wall clock.
 *
 * DEC-03: equal min/max is a legal fixed-rate range.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  RATE_6_PERCENT,
  RATE_7_PERCENT,
  USER_BORROWED,
  USER_COLLATERAL,
  USER_MAX_FEE,
} from "../../constants.js";
import { ERR_RATE_CHANGE_TOO_SOON } from "../../errors.js";
import { riskParamBigint } from "../../deployment.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";
import { advanceLedgerTime } from "../../harness/time.js";

describe("DEL-01 delegate cooldown", () => {
  let fx: Fixture;
  let sdk: SdkMutations;
  let troveId: number;
  let period: number;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
    period = Number(riskParamBigint(fx.deployment, "minimum_rate_change_period"));
    const tip = await fx.clients.highestRateActiveTrove(fx.admin, 1);
    const opened = await sdk.openTrove(fx.borrowerA, {
      collateral: USER_COLLATERAL,
      borrowed: USER_BORROWED,
      annualRate: RATE_6_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
      orderingHint: { previous_id: tip, next_id: null },
    });
    troveId = opened.id;
    await sdk.setInterestDelegate(fx.borrowerA, {
      troveId,
      delegate: fx.borrowerB.publicKey(),
      minimumRate: RATE_6_PERCENT,
      maximumRate: RATE_7_PERCENT,
      minimumChangePeriod: period,
    });
  }, 600_000);

  it("rejects a delegate rate change before the exact cooldown", async () => {
    await expect(
      sdk.adjustTrove(fx.borrowerB, {
        troveId,
        adjustment: {
          collateral_deposit: 0n,
          collateral_withdrawal: 0n,
          debt_increase: 0n,
          debt_repayment: 0n,
        },
        newAnnualRate: RATE_7_PERCENT,
        maximumUpfrontFee: USER_MAX_FEE,
      }),
    ).rejects.toThrow(ERR_RATE_CHANGE_TOO_SOON);
  });

  it("allows the delegate after ledger time advances past the period", async () => {
    await advanceLedgerTime(period + 1);
    const adjusted = (await sdk.adjustTrove(fx.borrowerB, {
      troveId,
      adjustment: {
        collateral_deposit: 0n,
        collateral_withdrawal: 0n,
        debt_increase: 0n,
        debt_repayment: 0n,
      },
      newAnnualRate: RATE_7_PERCENT,
      maximumUpfrontFee: USER_MAX_FEE,
    })) as { annual_interest_rate?: unknown };
    expect(BigInt(String(adjusted.annual_interest_rate ?? 0))).toBe(
      RATE_7_PERCENT,
    );
  });
});
