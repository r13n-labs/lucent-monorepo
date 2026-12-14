import { describe, expect, it } from "vitest";

import {
  RATE_SCALE,
  type RedemptionBranchInput,
  projectRedemption,
  routeRedemption,
} from "../src/redemption/domain/routing.js";

function branch(overrides: Partial<RedemptionBranchInput> = {}): RedemptionBranchInput {
  return {
    id: "xlm",
    token: "XLM",
    active: true,
    redeemable: true,
    totalDebt: 1_000n,
    unbackedDebt: 0n,
    price: 10n * RATE_SCALE,
    feeFloor: RATE_SCALE / 200n,
    target: {
      troveId: 7,
      status: "Active",
      entireCollateral: 200n,
      entireDebt: 1_000n,
      annualInterestRate: RATE_SCALE / 20n,
      collateralRatio: 2n * RATE_SCALE,
      eligible: true,
    },
    ...overrides,
  };
}

describe("redemption routing", () => {
  it("projects a bounded batch, counting skipped troves and rounding each fee", () => {
    const b = branch();
    const first = b.target!;
    b.totalDebt = 3_000n;
    b.targets = [
      { ...first, eligible: false },
      { ...first, troveId: 8 },
      { ...first, troveId: 9 },
    ];
    const quote = (limit: number) =>
      projectRedemption(
        routeRedemption(1_500n, [b]),
        [b],
        new Map([["XLM", RATE_SCALE / 100n]]),
        limit,
      );
    expect(quote(2)).toMatchObject({ redeemedDebt: 1_000n, collateralSent: 99n, iterations: 2 });
    expect(quote(4)).toMatchObject({
      redeemedDebt: 1_500n,
      collateralSent: 149n,
      collateralFee: 1n,
      iterations: 3,
    });
  });

  it("routes proportionally by redeemable debt when no branch is unbacked", () => {
    const branches = [branch(), branch({ id: "btc", token: "BTC", totalDebt: 3_000n })];
    const routing = routeRedemption(400n, branches);
    expect(routing.usingUnbackedDebt).toBe(false);
    expect(routing.allocations.map((allocation) => allocation.amount)).toEqual([100n, 300n]);
  });

  it("caps and routes by unbacked debt when any branch is unbacked", () => {
    const branches = [
      branch({ unbackedDebt: 25n }),
      branch({ id: "btc", token: "BTC", totalDebt: 3_000n, unbackedDebt: 75n }),
    ];
    const routing = routeRedemption(200n, branches);
    expect(routing.allocatedDebt).toBe(100n);
    expect(routing.allocations.map((allocation) => allocation.amount)).toEqual([25n, 75n]);
  });

  it("projects only the first target because the deployed iteration limit is one", () => {
    const branches = [branch(), branch({ id: "btc", token: "BTC" })];
    const routing = routeRedemption(400n, branches);
    const rate = RATE_SCALE / 100n;
    const projection = projectRedemption(
      routing,
      branches,
      new Map([
        ["XLM", rate],
        ["BTC", rate],
      ]),
    );
    expect(projection.targetBranchId).toBe("xlm");
    expect(projection.redeemedDebt).toBe(200n);
    expect(projection.iterations).toBe(1);
    expect(projection.branchesUsed).toBe(1);
  });

  it("models an undercollateralized first target consuming the sole iteration", () => {
    const target = branch().target;
    if (!target) throw new Error("test branch target is required");
    const branches = [branch({ target: { ...target, eligible: false } })];
    const routing = routeRedemption(100n, branches);
    const projection = projectRedemption(routing, branches, new Map([["XLM", RATE_SCALE / 100n]]));
    expect(projection.redeemedDebt).toBe(0n);
    expect(projection.iterations).toBe(1);
  });
});

it("uses the redemption quote for payout while keeping normal-price eligibility", () => {
  const input = branch({ price: 100n * RATE_SCALE, redemptionPrice: 102n * RATE_SCALE });
  const result = projectRedemption(
    routeRedemption(1000n, [input]),
    [input],
    new Map([["XLM", 0n]]),
  );
  expect(result.collateralSent).toBe(1000n / 102n);
  input.target!.eligible = false;
  const skipped = projectRedemption(
    routeRedemption(1000n, [input]),
    [input],
    new Map([["XLM", 0n]]),
  );
  expect(skipped.redeemedDebt).toBe(0n);
});

it("uses the redemption quote for every payout in a bounded batch", () => {
  const input = branch({
    price: 100n * RATE_SCALE,
    redemptionPrice: 102n * RATE_SCALE,
    totalDebt: 30_600n,
  });
  const target = { ...input.target!, entireDebt: 10_200n, entireCollateral: 400n };
  input.target = { ...target, eligible: false };
  input.targets = [input.target, { ...target, troveId: 8 }, { ...target, troveId: 9 }];
  const quote = (limit: number) =>
    projectRedemption(
      routeRedemption(15_300n, [input]),
      [input],
      new Map([["XLM", RATE_SCALE / 100n]]),
      limit,
    );
  expect(quote(2)).toMatchObject({
    redeemedDebt: 10_200n,
    collateralSent: 99n,
    collateralFee: 1n,
    iterations: 2,
  });
  expect(quote(3)).toMatchObject({
    redeemedDebt: 15_300n,
    collateralSent: 149n,
    collateralFee: 1n,
    iterations: 3,
  });
});
