import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { assertRedemptionAuthorizationScope } from "../src/redemption/stellar/redemption-executor.js";
import { branch } from "./helpers.js";

const sourceAccount = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";
const amount = 10_000_000n;
const expectedRootArgs = [xdr.ScVal.scvU32(7)];
const starUsdSac = "CCTSOUSN26X2KQ5CIYGEFDQNJ5ITJBTCRYGI75OPPSU7JGDZF3IV43XX";

function contractInvocation(
  contractId: string,
  functionName: string,
  args: xdr.ScVal[],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contractId).toScAddress(),
        functionName: Buffer.from(functionName),
        args,
      }),
    ),
    subInvocations,
  });
}

function transferInvocation(transferAmount = amount) {
  return contractInvocation(starUsdSac, "transfer", [
    Address.fromString(sourceAccount).toScVal(),
    Address.fromString(branch.contracts.collateralRegistry).toScVal(),
    nativeToScVal(transferAmount, { type: "i128" }),
  ]);
}

function entry(children: xdr.SorobanAuthorizedInvocation[] = [transferInvocation()]) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: contractInvocation(
      branch.contracts.collateralRegistry,
      "redeem_collateral",
      expectedRootArgs,
      children,
    ),
  });
}

describe("redemption authorization scope", () => {
  it("accepts the exact registry call and starUSD transfer tree", () => {
    expect(() =>
      assertRedemptionAuthorizationScope(
        [entry()],
        branch.contracts.collateralRegistry,
        starUsdSac,
        sourceAccount,
        expectedRootArgs,
        amount,
      ),
    ).not.toThrow();
  });

  it("rejects a transfer for a different amount", () => {
    expect(() =>
      assertRedemptionAuthorizationScope(
        [entry([transferInvocation(amount + 1n)])],
        branch.contracts.collateralRegistry,
        starUsdSac,
        sourceAccount,
        expectedRootArgs,
        amount,
      ),
    ).toThrow(/transfer contains unexpected arguments/);
  });

  it("rejects extra authorization sub-invocations", () => {
    expect(() =>
      assertRedemptionAuthorizationScope(
        [entry([transferInvocation(), transferInvocation()])],
        branch.contracts.collateralRegistry,
        starUsdSac,
        sourceAccount,
        expectedRootArgs,
        amount,
      ),
    ).toThrow(/unexpected sub-invocation count/);
  });
});
