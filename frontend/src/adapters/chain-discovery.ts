import { Address, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";

import type { SanitizedDeployment } from "@/config/types.ts";

import { browserRpcUrl } from "./network.ts";

/**
 * Finds a wallet's vaults by reading contract storage directly, for when the
 * indexer is unavailable or behind. TroveManager's `NextTroveId` bounds the
 * allocated IDs, and the trove NFT's `Owner(id)` entries name each owner
 * (a closed vault's entry is removed with its NFT).
 *
 * The scan costs one RPC request per 100 vaults, so it is capped: past
 * CHAIN_SCAN_MAX_VAULTS the caller falls back to remembered vaults.
 */
export const CHAIN_SCAN_MAX_VAULTS = 2000;
const KEYS_PER_REQUEST = 100; // stellar-rpc accepts up to 200

type LedgerEntriesReader = Pick<rpc.Server, "getLedgerEntries">;

function contractKey(contract: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(),
    key,
    durability: xdr.ContractDataDurability.persistent,
  }));
}

// A depleted deposit can round to zero while the snapshot still exists.
// claim_collateral checks initial_deposit, which depositor() does not expose.
export async function canClaimStashedCollateral(
  config: SanitizedDeployment,
  depositor: string,
  server: LedgerEntriesReader = new rpc.Server(browserRpcUrl(config), { allowHttp: config.flags.local_network }),
): Promise<boolean> {
  const key = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Deposit"),
    Address.fromString(depositor).toScVal(),
  ]);
  const { entries } = await server.getLedgerEntries(contractKey(config.contracts.stability_pool, key));
  const entry = entries[0]?.val;
  if (entry?.type !== "contractData") throw new Error("Stability Pool snapshot unavailable");
  const snapshot = scValToNative(entry.contractData.val) as {
    initial_deposit: bigint;
    stashed_collateral: bigint;
  };
  return snapshot.initial_deposit === 0n && snapshot.stashed_collateral > 0n;
}

function ownerKey(troveNft: string, troveId: number): xdr.LedgerKey {
  return contractKey(troveNft, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Owner"), xdr.ScVal.scvU32(troveId)]));
}

/** A unit enum variant key encodes as [Symbol]; accept a bare symbol too. */
function keyName(key: xdr.ScVal): unknown {
  const native = scValToNative(key) as unknown;
  return Array.isArray(native) ? native[0] : native;
}

export async function discoverWalletVaultsOnChain(
  config: SanitizedDeployment,
  owner: string,
  server: LedgerEntriesReader = new rpc.Server(browserRpcUrl(config), { allowHttp: config.flags.local_network }),
): Promise<{ ids: number[]; ledger: number }> {
  const instance = await server.getLedgerEntries(
    contractKey(config.contracts.trove_manager, xdr.ScVal.scvLedgerKeyContractInstance()),
  );
  const entry = instance.entries[0];
  if (!entry || entry.val.type !== "contractData" || entry.val.contractData.val.type !== "scvContractInstance") {
    throw new Error("TroveManager instance is unavailable");
  }
  let nextTroveId: number | undefined;
  for (const item of entry.val.contractData.val.instance.storage ?? []) {
    if (keyName(item.key) === "NextTroveId") nextTroveId = Number(scValToNative(item.val));
  }
  if (!Number.isSafeInteger(nextTroveId) || nextTroveId! < 1) throw new Error("TroveManager has no readable NextTroveId");
  const allocated = nextTroveId! - 1;
  if (allocated > CHAIN_SCAN_MAX_VAULTS) {
    throw new Error(`${allocated} vaults exceed the ${CHAIN_SCAN_MAX_VAULTS}-vault browser scan`);
  }

  const ids: number[] = [];
  let ledger = instance.latestLedger;
  for (let first = 1; first <= allocated; first += KEYS_PER_REQUEST) {
    const batch = Array.from({ length: Math.min(KEYS_PER_REQUEST, allocated - first + 1) }, (_, i) => first + i);
    const result = await server.getLedgerEntries(...batch.map((id) => ownerKey(config.contracts.trove_nft, id)));
    for (const found of result.entries) {
      if (found.val.type !== "contractData") continue;
      const data = found.val.contractData;
      if (scValToNative(data.val) !== owner) continue;
      const [, id] = scValToNative(data.key) as [string, number];
      ids.push(Number(id));
    }
    ledger = result.latestLedger;
  }
  return { ids: ids.sort((a, b) => a - b), ledger };
}
