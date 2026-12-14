import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { assertLiquidationAuthorizationScope } from "../src/liquidation/stellar/liquidation-executor.js";
import { branch } from "./helpers.js";

const sourceAccount = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";
const expectedArgs = [xdr.ScVal.scvU32(7)];

function invocation(subInvocations: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(branch.contracts.branchManager).toScAddress(),
        functionName: Buffer.from("batch_liquidate_troves"),
        args: expectedArgs,
      }),
    ),
    subInvocations,
  });
}

function entry(rootInvocation = invocation()) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation,
  });
}

describe("liquidation authorization scope", () => {
  it("accepts only the exact expected BranchManager invocation", () => {
    expect(() =>
      assertLiquidationAuthorizationScope(
        [entry()],
        branch.contracts.branchManager,
        sourceAccount,
        expectedArgs,
      ),
    ).not.toThrow();
  });

  it("rejects changed arguments and extra authorization entries", () => {
    expect(() =>
      assertLiquidationAuthorizationScope(
        [entry()],
        branch.contracts.branchManager,
        sourceAccount,
        [xdr.ScVal.scvU32(8)],
      ),
    ).toThrow(/unexpected arguments/);
    expect(() =>
      assertLiquidationAuthorizationScope(
        [entry(), entry()],
        branch.contracts.branchManager,
        sourceAccount,
        expectedArgs,
      ),
    ).toThrow(/unexpected authorization count/);
  });

  it("rejects authorization sub-invocations", () => {
    expect(() =>
      assertLiquidationAuthorizationScope(
        [entry(invocation([invocation()]))],
        branch.contracts.branchManager,
        sourceAccount,
        expectedArgs,
      ),
    ).toThrow(/unexpected sub-invocations/);
  });
});
