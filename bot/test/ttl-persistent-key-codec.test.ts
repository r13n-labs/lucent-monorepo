import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import { type LucentPersistentKeySpec } from "../src/ttl/domain/persistent-target.js";
import {
  createLucentPersistentTarget,
  decodeLucentPersistentLedgerKey,
  lucentPersistentKeyScVal,
  lucentPersistentLedgerKey,
  persistentContractId,
} from "../src/ttl/stellar/persistent-key-codec.js";

type Fixture = {
  provenance: {
    lucent_source_commit: string;
    soroban_sdk: string;
    stellar_tokens: string;
  };
  inputs: { trove_id: number; scale: string; account: string; contract: string };
  scval_xdr_hex: Record<LucentPersistentKeySpec["kind"], string>;
};

const fixture = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "fixtures/lucent-persistent-key-xdr-a326aa4.json"),
    "utf8",
  ),
) as Fixture;
const deployment = loadDeploymentManifest(
  resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
  {
    environment: "testnet",
    rpcUrls: ["https://rpc.example.test"],
    submitRpcUrl: null,
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: null,
  },
);
const branch = deployment.branches[0];
if (!branch) throw new Error("test deployment has no branch");

const account = fixture.inputs.account;
const specs: Record<LucentPersistentKeySpec["kind"], LucentPersistentKeySpec> = {
  trove: { kind: "trove", troveId: fixture.inputs.trove_id },
  trove_batch: { kind: "trove_batch", manager: account },
  trove_batch_members: { kind: "trove_batch_members", manager: fixture.inputs.contract },
  interest_delegate: { kind: "interest_delegate", troveId: fixture.inputs.trove_id },
  interest_batch_manager: { kind: "interest_batch_manager", manager: account },
  sorted_node: { kind: "sorted_node", troveId: fixture.inputs.trove_id },
  stability_collateral_sum: {
    kind: "stability_collateral_sum",
    scale: BigInt(fixture.inputs.scale),
  },
  stability_yield_sum: { kind: "stability_yield_sum", scale: BigInt(fixture.inputs.scale) },
  stability_deposit: { kind: "stability_deposit", depositor: account },
  collateral_surplus_claim: { kind: "collateral_surplus_claim", account },
  nft_owner: { kind: "nft_owner", troveId: fixture.inputs.trove_id },
  nft_balance: { kind: "nft_balance", owner: account },
};

describe("Lucent persistent ledger-key codec", () => {
  it("matches independently generated Rust contracttype XDR fixtures", () => {
    expect(fixture.provenance).toMatchObject({
      // Independent serialization vectors retain their original generation provenance.
      lucent_source_commit: "a326aa497d7578ca54ac639895daf32c1f23bf7d",
      soroban_sdk: "25.3.1",
      stellar_tokens: "0.7.0",
    });
    for (const [kind, spec] of Object.entries(specs) as Array<
      [LucentPersistentKeySpec["kind"], LucentPersistentKeySpec]
    >) {
      expect(lucentPersistentKeyScVal(spec).toXDR("hex"), kind).toBe(fixture.scval_xdr_hex[kind]);
    }
  });

  it("wraps every key in the approved branch contract and persistent durability", () => {
    for (const spec of Object.values(specs)) {
      const ledgerKey = lucentPersistentLedgerKey(branch, spec);
      expect(ledgerKey.switch()).toEqual(xdr.LedgerEntryType.contractData());
      expect(ledgerKey.contractData().durability()).toEqual(
        xdr.ContractDataDurability.persistent(),
      );
      const expectedContract = persistentContractId(branch, spec);
      expect(ledgerKey.contractData().contract().toXDR("base64")).toBe(
        Address.fromString(expectedContract).toScAddress().toXDR("base64"),
      );
      expect(decodeLucentPersistentLedgerKey(branch, ledgerKey)).toEqual(spec);
    }
  });

  it("creates stable semantic targets without accepting arbitrary contract IDs", () => {
    const target = createLucentPersistentTarget({
      branch,
      key: { kind: "trove", troveId: 7 },
      source: "trove-reconciliation",
      lifecycle: "required",
      proofLedger: 123n,
    });
    expect(target).toMatchObject({
      id: "xlm:trove:7",
      contractId: branch.contracts.troveManager,
      proofLedger: 123n,
    });
    expect(
      xdr.LedgerKey.fromXDR(target.ledgerKeyXdr, "base64").contractData().key().toXDR("hex"),
    ).toBe(fixture.scval_xdr_hex.trove);
  });

  it("rejects invalid identifiers, scales, and addresses", () => {
    expect(() => lucentPersistentKeyScVal({ kind: "trove", troveId: 0 })).toThrow(/positive u32/);
    expect(() => lucentPersistentKeyScVal({ kind: "stability_yield_sum", scale: -1n })).toThrow(
      /u64/,
    );
    expect(() =>
      lucentPersistentKeyScVal({ kind: "stability_deposit", depositor: "not-an-address" }),
    ).toThrow(/Soroban address/);
  });
});
