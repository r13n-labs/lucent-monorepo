import { describe, expect, it } from "vitest";

import { assertRedemptionBranchRoles } from "../src/redemption/stellar/redemption-executor.js";
import { branch } from "./helpers.js";

function roles() {
  return {
    active_pool: branch.contracts.activePool,
    borrower_operations: branch.contracts.borrowerOperations,
    collateral_registry: branch.contracts.collateralRegistry,
    collateral_surplus_pool: branch.contracts.collateralSurplusPool,
    default_pool: branch.contracts.defaultPool,
    price_oracle: branch.contracts.priceFeed,
    sorted_troves: branch.contracts.sortedTroves,
    stability_pool: branch.contracts.stabilityPool,
    star_usd_controller: branch.contracts.starUsdController,
    trove_manager: branch.contracts.troveManager,
    trove_nft: branch.contracts.troveNft,
  };
}

describe("redemption deployment compatibility", () => {
  it("accepts an exact BranchManager role graph", () => {
    expect(() => assertRedemptionBranchRoles(branch, roles())).not.toThrow();
  });

  it("rejects a role graph that differs from the deployment manifest", () => {
    expect(() =>
      assertRedemptionBranchRoles(branch, {
        ...roles(),
        sorted_troves: branch.contracts.troveManager,
      }),
    ).toThrow(/sorted_troves role does not match/);
  });
});
