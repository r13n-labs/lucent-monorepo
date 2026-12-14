/**
 * Indexer address book, generated from a deployment manifest by
 * `scripts/sync-deployment.ts`. Never hardcode contract IDs — Phase 11
 * requires loading them "from the verified deployment manifest".
 */
import addresses from "./generated/addresses.json";
import type { StorageVersions } from "./storage-layouts";

export type AddressBook = {
  network: string;
  passphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  startBlock: number;
  historyMode?: "fullReplay" | "partialHistory";
  assets: { nativeXlmSac: string; starUsdSac: string; starUsdCode: string };
  contracts: {
    collateral_registry: string;
    star_usd_controller: string;
    price_feed: string;
    active_pool: string;
    default_pool: string;
    coll_surplus_pool: string;
    stability_pool: string;
    trove_manager: string;
    sorted_troves: string;
    borrower_operations: string;
    trove_nft: string;
    branch_manager: string;
    branch_registration_coordinator: string;
  };
  /** Storage versions verified on-chain when the address book was written. */
  storageVersions: StorageVersions;
  riskParameters: Record<string, string>;
  fingerprint?: string;
};

export const ADDRESSES = addresses as AddressBook;
if (!ADDRESSES.storageVersions) {
  throw new Error("Address book has no storageVersions: regenerate it with npm run config:<network>");
}
export const HISTORY_MODE = ADDRESSES.historyMode ?? "partialHistory";

/**
 * The single branch present in every current deployment. Branch identity is the
 * collateral token SAC; `branch/activated` can add more at runtime.
 */
export const PRIMARY_BRANCH_ID = ADDRESSES.assets.nativeXlmSac;
export const PRIMARY_BRANCH_INDEX = 0;

/** Scale factors from contracts/shared/src — amounts 1e7, rates/prices 1e14. */
export const AMOUNT_SCALE = 10_000_000n;
export const RATE_SCALE = 100_000_000_000_000n;

/**
 * Interest-rate bracket bucketing. Ebisu floored an 18-decimal rate to 3
 * decimals; the equivalent at RATE_SCALE (1e14) is flooring to 1e11.
 */
export const RATE_BRACKET_STEP = 100_000_000_000n;

export function flooredRate(rate: bigint): bigint {
  return (rate / RATE_BRACKET_STEP) * RATE_BRACKET_STEP;
}
