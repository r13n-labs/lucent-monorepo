import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { extractTokenTransfers } from "../src/redemption/stellar/transaction-auditor.js";

function transferEvent(input: {
  tokenContract: string;
  from: string;
  to: string;
  amount: bigint;
  assetName?: string;
  extraTopic?: string;
}): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: Address.fromString(input.tokenContract).toScAddress().contractId(),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: [
          xdr.ScVal.scvSymbol("transfer"),
          Address.fromString(input.from).toScVal(),
          Address.fromString(input.to).toScVal(),
          ...(input.assetName ? [xdr.ScVal.scvSymbol(input.assetName)] : []),
          ...(input.extraTopic ? [xdr.ScVal.scvSymbol(input.extraTopic)] : []),
        ],
        data: nativeToScVal(input.amount, { type: "i128" }),
      }),
    ),
  });
}

describe("transaction audit token events", () => {
  it("extracts exact positive Stellar token transfers", () => {
    const tokenContract = StrKey.encodeContract(Buffer.alloc(32, 1));
    const from = Keypair.random().publicKey();
    const to = Keypair.random().publicKey();
    expect(
      extractTokenTransfers([[transferEvent({ tokenContract, from, to, amount: 123n })]]),
    ).toEqual([{ tokenContract, from, to, amount: 123n }]);
  });

  it("accepts the optional token metadata topic emitted by current SAC contracts", () => {
    const tokenContract = StrKey.encodeContract(Buffer.alloc(32, 3));
    const from = Keypair.random().publicKey();
    const to = Keypair.random().publicKey();
    expect(
      extractTokenTransfers([
        [transferEvent({ tokenContract, from, to, amount: 456n, assetName: "native" })],
      ]),
    ).toEqual([{ tokenContract, from, to, amount: 456n }]);
  });

  it("ignores events that do not have the standard transfer shape", () => {
    const event = transferEvent({
      tokenContract: StrKey.encodeContract(Buffer.alloc(32, 2)),
      from: Keypair.random().publicKey(),
      to: Keypair.random().publicKey(),
      amount: 1n,
    });
    event.body().v0().topics()[0] = xdr.ScVal.scvSymbol("mint");
    expect(extractTokenTransfers([[event]])).toEqual([]);

    expect(
      extractTokenTransfers([
        [
          transferEvent({
            tokenContract: StrKey.encodeContract(Buffer.alloc(32, 4)),
            from: Keypair.random().publicKey(),
            to: Keypair.random().publicKey(),
            amount: 1n,
            assetName: "native",
            extraTopic: "unexpected",
          }),
        ],
      ]),
    ).toEqual([]);
  });
});
