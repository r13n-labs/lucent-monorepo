import { Client as ContractClient, type Result } from "@stellar/stellar-sdk/contract";

import type {
  Client as BranchManagerClient,
  Roles as LegacyBranchManagerRoles,
} from "./generated/branch_manager/src/index.js";

type ClientOptions = Parameters<typeof ContractClient.fromWasmHash>[1];

/** The permissionless price read added to BranchManager after the legacy bindings. */
export type PriceFetchResult = {
  new_failure: boolean;
  price: { price: bigint; updated_at: bigint };
};

/**
 * BranchManager surface used by the keepers, typed from the legacy bindings plus the
 * methods and shapes that the mainnet-v1 ABI adds. Roles are decoded by the reviewed ABI
 * and must be passed through `normalizeBranchManagerRoles`.
 */
export type ReviewedBranchManagerClient = ContractClient &
  Pick<
    BranchManagerClient,
    | "batch_liquidate_troves"
    | "bootstrapping"
    | "minting_debt_allowed"
    | "pause_guardian"
    | "redemption_price"
    | "redemption_state"
    | "risk_parameters"
    | "shutdown_price"
    | "shutdown_time"
    | "version"
  > & {
    roles(): Promise<{ result: Result<BranchManagerRoleSet> }>;
    fetch_price(): Promise<{ result: Result<PriceFetchResult> }>;
  };

/** Legacy bindings name the price role `price_oracle`; mainnet-v1 renamed it `price_feed`. */
export type BranchManagerRoleSet = Omit<LegacyBranchManagerRoles, "price_oracle"> &
  (
    | { price_oracle: string; price_feed?: undefined }
    | { price_feed: string; price_oracle?: undefined }
  );

export function normalizeBranchManagerRoles(roles: BranchManagerRoleSet): LegacyBranchManagerRoles {
  const { price_feed, price_oracle, ...rest } = roles;
  const priceRole = price_feed ?? price_oracle;
  if (typeof priceRole !== "string" || (price_feed !== undefined && price_oracle !== undefined)) {
    throw new Error("BranchManager roles must name exactly one price feed address");
  }
  return { ...rest, price_oracle: priceRole };
}

const clients = new Map<string, Promise<ReviewedBranchManagerClient>>();

/**
 * Builds a BranchManager client from the exact reviewed Wasm hash (the on-chain contract
 * spec), the same mechanism the redemption reader uses for the reviewed testnet deployment.
 * Callers must pin `wasmHash` from an exact-match allowlist.
 */
export async function reviewedBranchManagerClient(
  options: ClientOptions,
  wasmHash: string,
): Promise<ReviewedBranchManagerClient> {
  const key = `${options.rpcUrl}:${options.contractId}:${options.publicKey ?? ""}:${wasmHash}`;
  let client = clients.get(key);
  if (!client) {
    client = ContractClient.fromWasmHash(wasmHash, options) as Promise<ReviewedBranchManagerClient>;
    clients.set(key, client);
  }
  try {
    return await client;
  } catch (error) {
    clients.delete(key);
    throw error;
  }
}
