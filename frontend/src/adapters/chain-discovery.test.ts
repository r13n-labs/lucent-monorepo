import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import mainnet from "@/config/generated/mainnet-deployment.json";
import type { SanitizedDeployment } from "@/config/types.ts";
import { CHAIN_SCAN_MAX_VAULTS, discoverWalletVaultsOnChain } from "./chain-discovery.ts";

const config = mainnet as unknown as SanitizedDeployment;
const owner = Keypair.random().publicKey(), other = Keypair.random().publicKey();

const entry = (key: xdr.ScVal, val: xdr.ScVal) => ({
  key: undefined, val: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: Address.fromString(config.contracts.trove_nft).toScAddress(),
    key, durability: xdr.ContractDataDurability.persistent, val,
  })),
});
const instance = (nextTroveId: number) => entry(xdr.ScVal.scvLedgerKeyContractInstance(),
  xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
    storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("NextTroveId")]), val: xdr.ScVal.scvU32(nextTroveId) })],
  })));
const owned = (id: number, address: string) => entry(
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Owner"), xdr.ScVal.scvU32(id)]), nativeToScVal(Address.fromString(address)));

/** Owners by id; ids absent from the map have no entry (closed vaults). */
function server(next: number, owners: Record<number, string>) {
  const calls: number[] = [];
  let id = 1;
  const getLedgerEntries = vi.fn(async (...keys: xdr.LedgerKey[]) => {
    if (calls.length === 0) { calls.push(keys.length); return { latestLedger: 5, entries: [instance(next)] }; }
    calls.push(keys.length);
    const batch = Array.from({ length: keys.length }, () => id++);
    return { latestLedger: 6, entries: batch.filter((i) => owners[i]).map((i) => owned(i, owners[i]!)) };
  });
  return { calls, reader: { getLedgerEntries } as never };
}

describe("discoverWalletVaultsOnChain", () => {
  it("returns only the wallet's open vaults, in batches of 100", async () => {
    const { reader, calls } = server(251, { 1: owner, 2: other, 150: owner, 250: owner });
    await expect(discoverWalletVaultsOnChain(config, owner, reader)).resolves.toEqual({ ids: [1, 150, 250], ledger: 6 });
    expect(calls).toEqual([1, 100, 100, 50]);
  });
  it("handles a deployment with no vaults", async () => {
    const { reader } = server(1, {});
    await expect(discoverWalletVaultsOnChain(config, owner, reader)).resolves.toEqual({ ids: [], ledger: 5 });
  });
  it("refuses a scan beyond the browser cap", async () => {
    const { reader } = server(CHAIN_SCAN_MAX_VAULTS + 2, {});
    await expect(discoverWalletVaultsOnChain(config, owner, reader)).rejects.toThrow(/browser scan/);
  });
  it("fails loudly when TroveManager cannot be read", async () => {
    const reader = { getLedgerEntries: vi.fn(async () => ({ latestLedger: 1, entries: [] })) } as never;
    await expect(discoverWalletVaultsOnChain(config, owner, reader)).rejects.toThrow(/unavailable/);
  });
});
