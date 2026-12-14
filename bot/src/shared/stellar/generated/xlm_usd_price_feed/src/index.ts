import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}




export const Errors = {
  1: {message:"InvalidAdmin"},
  2: {message:"InvalidXlmSac"},
  3: {message:"InvalidSource"},
  4: {message:"DuplicateSource"},
  5: {message:"InvalidSourceAge"},
  6: {message:"InvalidFallbackAge"},
  7: {message:"InvalidDeviation"},
  8: {message:"InvalidSourcePrice"},
  9: {message:"SourceDisagreement"},
  10: {message:"TerminalFailure"},
  12: {message:"InvalidBranchManager"},
  13: {message:"NotAdmin"},
  14: {message:"NotInitialized"},
  15: {message:"ArithmeticOverflow"},
  16: {message:"NoPendingUpgrade"},
  17: {message:"InvalidUpgradeWasmHash"},
  18: {message:"UpgradeTimelockNotElapsed"},
  19: {message:"UpgradeArithmeticOverflow"}
}


export interface OracleConfig {
  fallback_max_age: u64;
  max_deviation: i128;
  primary: OracleSource;
  secondary: OracleSource;
  source_max_age: u64;
}


export interface OracleSource {
  decimals: u32;
  expected_base: Sep40Asset;
  oracle: string;
}





export interface StarUsdBranchOperators {
  active_pool: string;
  borrower_operations: string;
  branch_manager: string;
  stability_pool: string;
  trove_manager: string;
}


export interface PendingUpgrade {
  proposed_at: u64;
  wasm_hash: Buffer;
}





/**
 * One-ledger snapshot of the branch data needed to allocate a redemption.
 * Keeping these values in one call avoids repeated Wasm instantiation and
 * makes every value in the registry quote internally consistent.
 */
export interface RedemptionBranchState {
  price: i128;
  redeemable: boolean;
  redemption_fee_floor: i128;
  total_debt: i128;
  unbacked_debt: i128;
}


/**
 * Normalized price returned by every Lucent-compatible oracle.
 */
export interface PriceData {
  /**
 * Quote-asset units per whole base asset, scaled by `decimals()`.
 */
price: i128;
  /**
 * Ledger timestamp at which this value was last updated.
 */
updated_at: u64;
}

/**
 * Asset identifier defined by Stellar Ecosystem Proposal 40.
 */
export type Sep40Asset = {tag: "Stellar", values: readonly [string]} | {tag: "Other", values: readonly [string]};


/**
 * Raw observation returned by a SEP-40 source.
 */
export interface Sep40PriceData {
  price: i128;
  timestamp: u64;
}


export interface Batch {
  annual_interest_rate: i128;
  annual_management_fee: i128;
  collateral: i128;
  last_debt_update_at: u64;
  last_rate_change_at: u64;
  manager: string;
  recorded_debt: i128;
  total_debt_shares: i128;
}


/**
 * Branch-local trove record. Trove IDs intentionally match the `u32`
 * identifier required by the Soroban NFT standard used for transferable
 * ownership.
 */
export interface Trove {
  annual_interest_rate: i128;
  batch_debt_shares: i128;
  batch_manager: Option<string>;
  collateral: i128;
  created_at: u64;
  debt: i128;
  id: u32;
  last_debt_update_at: u64;
  last_rate_change_at: u64;
  reward_snapshot_collateral: i128;
  reward_snapshot_debt: i128;
  stake: i128;
  status: TroveStatus;
  updated_at: u64;
}


/**
 * One atomic trove adjustment. Every field is an unsigned economic amount
 * represented as a non-negative `i128`; opposing fields cannot both be set.
 */
export interface Adjustment {
  collateral_deposit: i128;
  collateral_withdrawal: i128;
  debt_increase: i128;
  debt_repayment: i128;
}


export interface LatestBatch {
  accrued_interest: i128;
  accrued_management_fee: i128;
  batch: Batch;
  debt_without_redistribution: i128;
  weighted_management_fee: i128;
  weighted_recorded_debt: i128;
}


export interface LatestTrove {
  accrued_batch_management_fee: i128;
  accrued_interest: i128;
  entire_collateral: i128;
  entire_debt: i128;
  redistributed_collateral_gain: i128;
  redistributed_debt_gain: i128;
  trove: Trove;
  weighted_recorded_debt: i128;
}


export interface TroveChange {
  accrued_batch_management_fee: i128;
  collateral_decrease: i128;
  collateral_increase: i128;
  debt_decrease: i128;
  debt_increase: i128;
  new_weighted_batch_fee: i128;
  new_weighted_recorded_debt: i128;
  old_weighted_batch_fee: i128;
  old_weighted_recorded_debt: i128;
  redist_collateral_gain: i128;
  redist_debt_gain: i128;
  upfront_fee: i128;
}

export type TroveStatus = {tag: "NonExistent", values: void} | {tag: "Active", values: void} | {tag: "Zombie", values: void} | {tag: "ClosedByOwner", values: void} | {tag: "ClosedByLiquidation", values: void};


export interface OrderingHint {
  /**
 * Neighbor with an interest rate greater than or equal to this trove.
 */
next_id: Option<u32>;
  /**
 * Neighbor with an interest rate less than or equal to this trove.
 */
previous_id: Option<u32>;
}


/**
 * One bounded management-fee payout settled while a trove moves between
 * batch and individual accounting. A batch switch can involve at most the
 * old and new managers, so callers must never supply more than two entries.
 */
export interface BatchFeePayout {
  amount: i128;
  manager: string;
}


/**
 * Shared identity tuple for the trove and policy contracts that must agree
 * on one branch. Keeping it typed avoids long, order-sensitive address lists
 * at deployment verification boundaries.
 */
export interface CoreComponents {
  active_pool: string;
  borrower_operations: string;
  collateral_surplus_pool: string;
  default_pool: string;
  price_oracle: string;
  star_usd_controller: string;
  trove_manager: string;
  trove_nft: string;
}


/**
 * Immutable risk boundary used by the first single-collateral trove slice.
 */
export interface RiskParameters {
  /**
 * Additional collateral-ratio buffer for batched troves.
 */
batch_collateral_ratio_buffer: i128;
  collateral_gas_comp_cap: i128;
  /**
 * Must equal `COLLATERAL_GAS_COMPENSATION_DIVISOR`. It remains in the
 * serialized parameter set for ABI compatibility, but is not governable.
 */
collateral_gas_comp_divisor: i128;
  /**
 * System critical collateral ratio, scaled by `RATE_SCALE`.
 */
critical_collateral_ratio: i128;
  /**
 * Maximum aggregate active debt in starUSD base units.
 */
debt_cap: i128;
  liquidation_penalty_redist: i128;
  liquidation_penalty_sp: i128;
  maximum_annual_batch_fee: i128;
  maximum_annual_interest_rate: i128;
  minimum_annual_interest_rate: i128;
  /**
 * Minimum collateral ratio, scaled by `RATE_SCALE`.
 */
minimum_collateral_ratio: i128;
  /**
 * Minimum non-zero trove debt in starUSD base units.
 */
minimum_debt: i128;
  minimum_rate_change_period: u64;
  minimum_stability_pool_balance: i128;
  rate_change_cooldown: u64;
  redemption_fee_floor: i128;
  /**
 * Irreversible shutdown threshold, scaled by `RATE_SCALE`.
 */
shutdown_collateral_ratio: i128;
  stability_pool_yield_split: i128;
  upfront_interest_period: u64;
  urgent_redemption_bonus: i128;
}


export interface CloseTroveResult {
  collateral: i128;
  debt: i128;
  owner: string;
}


export interface InterestDelegate {
  account: string;
  maximum_rate: i128;
  minimum_change_period: u64;
  minimum_rate: i128;
}


export interface OpenTroveRequest {
  annual_interest_rate: i128;
  batch_manager: Option<string>;
  /**
 * starUSD delivered to the owner, excluding the upfront fee.
 */
borrowed_amount: i128;
  collateral_amount: i128;
  ordering_hint: OrderingHint;
  owner: string;
  upfront_fee: i128;
}


export interface RedemptionResult {
  collateral_fee: i128;
  collateral_sent: i128;
  iterations: u32;
  redeemed_debt: i128;
  requested_debt: i128;
}


export interface LiquidationTotals {
  collateral_compensation: i128;
  collateral_redistributed: i128;
  collateral_surplus: i128;
  collateral_to_sp: i128;
  debt_offset: i128;
  debt_redistributed: i128;
  troves_liquidated: u32;
}


export interface AdjustTroveRequest {
  adjustment: Adjustment;
  new_annual_rate: Option<i128>;
  ordering_hint: OrderingHint;
  trove_id: u32;
  upfront_fee: i128;
}


export interface BatchSwitchRequest {
  individual_interest_rate: i128;
  maximum_upfront_fee: i128;
  new_batch_manager: Option<string>;
  ordering_hint: OrderingHint;
  owner: string;
  trove_id: u32;
}


export interface BatchUpdateRequest {
  annual_interest_rate: i128;
  annual_management_fee: i128;
  manager: string;
  maximum_upfront_fee: i128;
  ordering_hints: Array<OrderingHint>;
}


export interface InterestBatchManager {
  manager: string;
  maximum_rate: i128;
  minimum_change_period: u64;
  minimum_rate: i128;
}


export interface BorrowerOpenTroveRequest {
  annual_interest_rate: i128;
  batch_manager: Option<string>;
  borrowed_amount: i128;
  collateral_amount: i128;
  maximum_upfront_fee: i128;
  ordering_hint: OrderingHint;
  owner: string;
}


export interface BorrowerAdjustTroveRequest {
  adjustment: Adjustment;
  caller: string;
  maximum_upfront_fee: i128;
  new_annual_rate: Option<i128>;
  ordering_hint: OrderingHint;
  trove_id: u32;
}


/**
 * Immutable component addresses registered for one collateral branch.
 *
 * This ABI type lives in the shared crate so contracts can call the registry
 * without linking the registry contract Wasm into their own artifact.
 */
export interface Branch {
  active_pool: string;
  borrower_operations: string;
  branch_manager: string;
  stability_pool: string;
  token: string;
  trove_manager: string;
  trove_nft: string;
}

export interface Client {
  /**
   * Construct and simulate a admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a asset transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  asset: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a price transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  price: (options?: MethodOptions) => Promise<AssembledTransaction<Result<PriceData>>>

  /**
   * Construct and simulate a quote transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  quote: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a max_age transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  max_age: (options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a primary transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  primary: (options?: MethodOptions) => Promise<AssembledTransaction<Result<OracleSource>>>

  /**
   * Construct and simulate a version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a decimals transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  decimals: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a secondary transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  secondary: (options?: MethodOptions) => Promise<AssembledTransaction<Result<OracleSource>>>

  /**
   * Construct and simulate a extend_ttl transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  extend_ttl: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a max_deviation transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  max_deviation: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a cancel_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_upgrade: ({admin}: {admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a source_max_age transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  source_max_age: (options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a execute_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  execute_upgrade: ({admin, new_wasm_hash}: {admin: string, new_wasm_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a last_good_price transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  last_good_price: (options?: MethodOptions) => Promise<AssembledTransaction<Result<PriceData>>>

  /**
   * Construct and simulate a pending_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_upgrade: (options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingUpgrade>>>

  /**
   * Construct and simulate a propose_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  propose_upgrade: ({admin, new_wasm_hash}: {admin: string, new_wasm_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a storage_version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  storage_version: (options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a upgrade_timelock transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  upgrade_timelock: (options?: MethodOptions) => Promise<AssembledTransaction<u64>>

  /**
   * Construct and simulate a report_terminal_failure transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  report_terminal_failure: ({branch_manager}: {branch_manager: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, xlm_sac, config}: {admin: string, xlm_sac: string, config: OracleConfig},
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy({admin, xlm_sac, config}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAAEgAAAAAAAAAMSW52YWxpZEFkbWluAAAAAQAAAAAAAAANSW52YWxpZFhsbVNhYwAAAAAAAAIAAAAAAAAADUludmFsaWRTb3VyY2UAAAAAAAADAAAAAAAAAA9EdXBsaWNhdGVTb3VyY2UAAAAABAAAAAAAAAAQSW52YWxpZFNvdXJjZUFnZQAAAAUAAAAAAAAAEkludmFsaWRGYWxsYmFja0FnZQAAAAAABgAAAAAAAAAQSW52YWxpZERldmlhdGlvbgAAAAcAAAAAAAAAEkludmFsaWRTb3VyY2VQcmljZQAAAAAACAAAAAAAAAASU291cmNlRGlzYWdyZWVtZW50AAAAAAAJAAAAAAAAAA9UZXJtaW5hbEZhaWx1cmUAAAAACgAAAAAAAAAUSW52YWxpZEJyYW5jaE1hbmFnZXIAAAAMAAAAAAAAAAhOb3RBZG1pbgAAAA0AAAAAAAAADk5vdEluaXRpYWxpemVkAAAAAAAOAAAAAAAAABJBcml0aG1ldGljT3ZlcmZsb3cAAAAAAA8AAAAAAAAAEE5vUGVuZGluZ1VwZ3JhZGUAAAAQAAAAAAAAABZJbnZhbGlkVXBncmFkZVdhc21IYXNoAAAAAAARAAAAAAAAABlVcGdyYWRlVGltZWxvY2tOb3RFbGFwc2VkAAAAAAAAEgAAAAAAAAAZVXBncmFkZUFyaXRobWV0aWNPdmVyZmxvdwAAAAAAABM=",
        "AAAAAAAAAAAAAAAFYWRtaW4AAAAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAFYXNzZXQAAAAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAFcHJpY2UAAAAAAAAAAAAAAQAAA+kAAAfQAAAACVByaWNlRGF0YQAAAAAAAAM=",
        "AAAAAAAAAAAAAAAFcXVvdGUAAAAAAAAAAAAAAQAAABE=",
        "AAAAAQAAAAAAAAAAAAAADE9yYWNsZUNvbmZpZwAAAAUAAAAAAAAAEGZhbGxiYWNrX21heF9hZ2UAAAAGAAAAAAAAAA1tYXhfZGV2aWF0aW9uAAAAAAAACwAAAAAAAAAHcHJpbWFyeQAAAAfQAAAADE9yYWNsZVNvdXJjZQAAAAAAAAAJc2Vjb25kYXJ5AAAAAAAH0AAAAAxPcmFjbGVTb3VyY2UAAAAAAAAADnNvdXJjZV9tYXhfYWdlAAAAAAAG",
        "AAAAAQAAAAAAAAAAAAAADE9yYWNsZVNvdXJjZQAAAAMAAAAAAAAACGRlY2ltYWxzAAAABAAAAAAAAAANZXhwZWN0ZWRfYmFzZQAAAAAAB9AAAAAKU2VwNDBBc3NldAAAAAAAAAAAAAZvcmFjbGUAAAAAABM=",
        "AAAAAAAAAAAAAAAHbWF4X2FnZQAAAAAAAAAAAQAAA+kAAAAGAAAAAw==",
        "AAAAAAAAAAAAAAAHcHJpbWFyeQAAAAAAAAAAAQAAA+kAAAfQAAAADE9yYWNsZVNvdXJjZQAAAAM=",
        "AAAAAAAAAAAAAAAHdmVyc2lvbgAAAAAAAAAAAQAAAAQ=",
        "AAAABQAAAAAAAAAAAAAADVByaWNlQWNjZXB0ZWQAAAAAAAACAAAABm9yYWNsZQAAAAAADnByaWNlX2FjY2VwdGVkAAAAAAABAAAAAAAAAAVwcmljZQAAAAAAB9AAAAAJUHJpY2VEYXRhAAAAAAAAAAAAAAI=",
        "AAAAAAAAAAAAAAAIZGVjaW1hbHMAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAAAAAAAJc2Vjb25kYXJ5AAAAAAAAAAAAAAEAAAPpAAAH0AAAAAxPcmFjbGVTb3VyY2UAAAAD",
        "AAAAAAAAAAAAAAAKZXh0ZW5kX3R0bAAAAAAAAAAAAAA=",
        "AAAABQAAAAAAAAAAAAAAEU9yYWNsZUluaXRpYWxpemVkAAAAAAAAAgAAAAZvcmFjbGUAAAAAAAtpbml0aWFsaXplZAAAAAAHAAAAAAAAAAd4bG1fc2FjAAAAABMAAAABAAAAAAAAAAdwcmltYXJ5AAAAB9AAAAAMT3JhY2xlU291cmNlAAAAAAAAAAAAAAAJc2Vjb25kYXJ5AAAAAAAH0AAAAAxPcmFjbGVTb3VyY2UAAAAAAAAAAAAAAA1pbml0aWFsX3ByaWNlAAAAAAAH0AAAAAlQcmljZURhdGEAAAAAAAAAAAAAAAAAAA5zb3VyY2VfbWF4X2FnZQAAAAAABgAAAAAAAAAAAAAAEGZhbGxiYWNrX21heF9hZ2UAAAAGAAAAAAAAAAAAAAANbWF4X2RldmlhdGlvbgAAAAAAAAsAAAAAAAAAAg==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAMAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAHeGxtX3NhYwAAAAATAAAAAAAAAAZjb25maWcAAAAAB9AAAAAMT3JhY2xlQ29uZmlnAAAAAA==",
        "AAAAAAAAAAAAAAANbWF4X2RldmlhdGlvbgAAAAAAAAAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAAOY2FuY2VsX3VwZ3JhZGUAAAAAAAEAAAAAAAAABWFkbWluAAAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAOc291cmNlX21heF9hZ2UAAAAAAAAAAAABAAAD6QAAAAYAAAAD",
        "AAAAAAAAAAAAAAAPZXhlY3V0ZV91cGdyYWRlAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAANbmV3X3dhc21faGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAPbGFzdF9nb29kX3ByaWNlAAAAAAAAAAABAAAD6QAAB9AAAAAJUHJpY2VEYXRhAAAAAAAAAw==",
        "AAAAAAAAAAAAAAAPcGVuZGluZ191cGdyYWRlAAAAAAAAAAABAAAD6AAAB9AAAAAOUGVuZGluZ1VwZ3JhZGUAAA==",
        "AAAAAAAAAAAAAAAPcHJvcG9zZV91cGdyYWRlAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAANbmV3X3dhc21faGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAPc3RvcmFnZV92ZXJzaW9uAAAAAAAAAAABAAAD6QAAAAQAAAAD",
        "AAAAAAAAAAAAAAAQdXBncmFkZV90aW1lbG9jawAAAAAAAAABAAAABg==",
        "AAAABQAAAAAAAAAAAAAAF1Rlcm1pbmFsRmFpbHVyZVJlcG9ydGVkAAAAAAIAAAAGb3JhY2xlAAAAAAAQdGVybWluYWxfZmFpbHVyZQAAAAMAAAAAAAAADmJyYW5jaF9tYW5hZ2VyAAAAAAATAAAAAQAAAAAAAAALc2h1dGRvd25fYXQAAAAABgAAAAAAAAAAAAAAD2xhc3RfZ29vZF9wcmljZQAAAAfQAAAACVByaWNlRGF0YQAAAAAAAAAAAAAC",
        "AAAAAAAAAAAAAAAXcmVwb3J0X3Rlcm1pbmFsX2ZhaWx1cmUAAAAAAQAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAABMAAAABAAAD6QAAAAYAAAAD",
        "AAAAAQAAAAAAAAAAAAAAFlN0YXJVc2RCcmFuY2hPcGVyYXRvcnMAAAAAAAUAAAAAAAAAC2FjdGl2ZV9wb29sAAAAABMAAAAAAAAAE2JvcnJvd2VyX29wZXJhdGlvbnMAAAAAEwAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAABMAAAAAAAAADnN0YWJpbGl0eV9wb29sAAAAAAATAAAAAAAAAA10cm92ZV9tYW5hZ2VyAAAAAAAAEw==",
        "AAAAAQAAAAAAAAAAAAAADlBlbmRpbmdVcGdyYWRlAAAAAAACAAAAAAAAAAtwcm9wb3NlZF9hdAAAAAAGAAAAAAAAAAl3YXNtX2hhc2gAAAAAAAPuAAAAIA==",
        "AAAABQAAAAAAAAAAAAAAD1VwZ3JhZGVDYW5jZWxlZAAAAAACAAAAB3VwZ3JhZGUAAAAABmNhbmNlbAAAAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAD1VwZ3JhZGVFeGVjdXRlZAAAAAACAAAAB3VwZ3JhZGUAAAAAB2V4ZWN1dGUAAAAAAQAAAAAAAAAJd2FzbV9oYXNoAAAAAAAD7gAAACAAAAABAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAD1VwZ3JhZGVQcm9wb3NlZAAAAAACAAAAB3VwZ3JhZGUAAAAAB3Byb3Bvc2UAAAAAAgAAAAAAAAAJd2FzbV9oYXNoAAAAAAAD7gAAACAAAAABAAAAAAAAAAtwcm9wb3NlZF9hdAAAAAAGAAAAAAAAAAI=",
        "AAAAAQAAAM5PbmUtbGVkZ2VyIHNuYXBzaG90IG9mIHRoZSBicmFuY2ggZGF0YSBuZWVkZWQgdG8gYWxsb2NhdGUgYSByZWRlbXB0aW9uLgpLZWVwaW5nIHRoZXNlIHZhbHVlcyBpbiBvbmUgY2FsbCBhdm9pZHMgcmVwZWF0ZWQgV2FzbSBpbnN0YW50aWF0aW9uIGFuZAptYWtlcyBldmVyeSB2YWx1ZSBpbiB0aGUgcmVnaXN0cnkgcXVvdGUgaW50ZXJuYWxseSBjb25zaXN0ZW50LgAAAAAAAAAAABVSZWRlbXB0aW9uQnJhbmNoU3RhdGUAAAAAAAAFAAAAAAAAAAVwcmljZQAAAAAAAAsAAAAAAAAACnJlZGVlbWFibGUAAAAAAAEAAAAAAAAAFHJlZGVtcHRpb25fZmVlX2Zsb29yAAAACwAAAAAAAAAKdG90YWxfZGVidAAAAAAACwAAAAAAAAANdW5iYWNrZWRfZGVidAAAAAAAAAs=",
        "AAAAAQAAADxOb3JtYWxpemVkIHByaWNlIHJldHVybmVkIGJ5IGV2ZXJ5IEx1Y2VudC1jb21wYXRpYmxlIG9yYWNsZS4AAAAAAAAACVByaWNlRGF0YQAAAAAAAAIAAAA/UXVvdGUtYXNzZXQgdW5pdHMgcGVyIHdob2xlIGJhc2UgYXNzZXQsIHNjYWxlZCBieSBgZGVjaW1hbHMoKWAuAAAAAAVwcmljZQAAAAAAAAsAAAA2TGVkZ2VyIHRpbWVzdGFtcCBhdCB3aGljaCB0aGlzIHZhbHVlIHdhcyBsYXN0IHVwZGF0ZWQuAAAAAAAKdXBkYXRlZF9hdAAAAAAABg==",
        "AAAAAgAAADpBc3NldCBpZGVudGlmaWVyIGRlZmluZWQgYnkgU3RlbGxhciBFY29zeXN0ZW0gUHJvcG9zYWwgNDAuAAAAAAAAAAAAClNlcDQwQXNzZXQAAAAAAAIAAAABAAAAAAAAAAdTdGVsbGFyAAAAAAEAAAATAAAAAQAAAAAAAAAFT3RoZXIAAAAAAAABAAAAEQ==",
        "AAAAAQAAACxSYXcgb2JzZXJ2YXRpb24gcmV0dXJuZWQgYnkgYSBTRVAtNDAgc291cmNlLgAAAAAAAAAOU2VwNDBQcmljZURhdGEAAAAAAAIAAAAAAAAABXByaWNlAAAAAAAACwAAAAAAAAAJdGltZXN0YW1wAAAAAAAABg==",
        "AAAAAQAAAAAAAAAAAAAABUJhdGNoAAAAAAAACAAAAAAAAAAUYW5udWFsX2ludGVyZXN0X3JhdGUAAAALAAAAAAAAABVhbm51YWxfbWFuYWdlbWVudF9mZWUAAAAAAAALAAAAAAAAAApjb2xsYXRlcmFsAAAAAAALAAAAAAAAABNsYXN0X2RlYnRfdXBkYXRlX2F0AAAAAAYAAAAAAAAAE2xhc3RfcmF0ZV9jaGFuZ2VfYXQAAAAABgAAAAAAAAAHbWFuYWdlcgAAAAATAAAAAAAAAA1yZWNvcmRlZF9kZWJ0AAAAAAAACwAAAAAAAAARdG90YWxfZGVidF9zaGFyZXMAAAAAAAAL",
        "AAAAAQAAAJNCcmFuY2gtbG9jYWwgdHJvdmUgcmVjb3JkLiBUcm92ZSBJRHMgaW50ZW50aW9uYWxseSBtYXRjaCB0aGUgYHUzMmAKaWRlbnRpZmllciByZXF1aXJlZCBieSB0aGUgU29yb2JhbiBORlQgc3RhbmRhcmQgdXNlZCBmb3IgdHJhbnNmZXJhYmxlCm93bmVyc2hpcC4AAAAAAAAAAAVUcm92ZQAAAAAAAA4AAAAAAAAAFGFubnVhbF9pbnRlcmVzdF9yYXRlAAAACwAAAAAAAAARYmF0Y2hfZGVidF9zaGFyZXMAAAAAAAALAAAAAAAAAA1iYXRjaF9tYW5hZ2VyAAAAAAAD6AAAABMAAAAAAAAACmNvbGxhdGVyYWwAAAAAAAsAAAAAAAAACmNyZWF0ZWRfYXQAAAAAAAYAAAAAAAAABGRlYnQAAAALAAAAAAAAAAJpZAAAAAAABAAAAAAAAAATbGFzdF9kZWJ0X3VwZGF0ZV9hdAAAAAAGAAAAAAAAABNsYXN0X3JhdGVfY2hhbmdlX2F0AAAAAAYAAAAAAAAAGnJld2FyZF9zbmFwc2hvdF9jb2xsYXRlcmFsAAAAAAALAAAAAAAAABRyZXdhcmRfc25hcHNob3RfZGVidAAAAAsAAAAAAAAABXN0YWtlAAAAAAAACwAAAAAAAAAGc3RhdHVzAAAAAAfQAAAAC1Ryb3ZlU3RhdHVzAAAAAAAAAAAKdXBkYXRlZF9hdAAAAAAABg==",
        "AAAAAQAAAJFPbmUgYXRvbWljIHRyb3ZlIGFkanVzdG1lbnQuIEV2ZXJ5IGZpZWxkIGlzIGFuIHVuc2lnbmVkIGVjb25vbWljIGFtb3VudApyZXByZXNlbnRlZCBhcyBhIG5vbi1uZWdhdGl2ZSBgaTEyOGA7IG9wcG9zaW5nIGZpZWxkcyBjYW5ub3QgYm90aCBiZSBzZXQuAAAAAAAAAAAAAApBZGp1c3RtZW50AAAAAAAEAAAAAAAAABJjb2xsYXRlcmFsX2RlcG9zaXQAAAAAAAsAAAAAAAAAFWNvbGxhdGVyYWxfd2l0aGRyYXdhbAAAAAAAAAsAAAAAAAAADWRlYnRfaW5jcmVhc2UAAAAAAAALAAAAAAAAAA5kZWJ0X3JlcGF5bWVudAAAAAAACw==",
        "AAAAAQAAAAAAAAAAAAAAC0xhdGVzdEJhdGNoAAAAAAYAAAAAAAAAEGFjY3J1ZWRfaW50ZXJlc3QAAAALAAAAAAAAABZhY2NydWVkX21hbmFnZW1lbnRfZmVlAAAAAAALAAAAAAAAAAViYXRjaAAAAAAAB9AAAAAFQmF0Y2gAAAAAAAAAAAAAG2RlYnRfd2l0aG91dF9yZWRpc3RyaWJ1dGlvbgAAAAALAAAAAAAAABd3ZWlnaHRlZF9tYW5hZ2VtZW50X2ZlZQAAAAALAAAAAAAAABZ3ZWlnaHRlZF9yZWNvcmRlZF9kZWJ0AAAAAAAL",
        "AAAAAQAAAAAAAAAAAAAAC0xhdGVzdFRyb3ZlAAAAAAgAAAAAAAAAHGFjY3J1ZWRfYmF0Y2hfbWFuYWdlbWVudF9mZWUAAAALAAAAAAAAABBhY2NydWVkX2ludGVyZXN0AAAACwAAAAAAAAARZW50aXJlX2NvbGxhdGVyYWwAAAAAAAALAAAAAAAAAAtlbnRpcmVfZGVidAAAAAALAAAAAAAAAB1yZWRpc3RyaWJ1dGVkX2NvbGxhdGVyYWxfZ2FpbgAAAAAAAAsAAAAAAAAAF3JlZGlzdHJpYnV0ZWRfZGVidF9nYWluAAAAAAsAAAAAAAAABXRyb3ZlAAAAAAAH0AAAAAVUcm92ZQAAAAAAAAAAAAAWd2VpZ2h0ZWRfcmVjb3JkZWRfZGVidAAAAAAACw==",
        "AAAAAQAAAAAAAAAAAAAAC1Ryb3ZlQ2hhbmdlAAAAAAwAAAAAAAAAHGFjY3J1ZWRfYmF0Y2hfbWFuYWdlbWVudF9mZWUAAAALAAAAAAAAABNjb2xsYXRlcmFsX2RlY3JlYXNlAAAAAAsAAAAAAAAAE2NvbGxhdGVyYWxfaW5jcmVhc2UAAAAACwAAAAAAAAANZGVidF9kZWNyZWFzZQAAAAAAAAsAAAAAAAAADWRlYnRfaW5jcmVhc2UAAAAAAAALAAAAAAAAABZuZXdfd2VpZ2h0ZWRfYmF0Y2hfZmVlAAAAAAALAAAAAAAAABpuZXdfd2VpZ2h0ZWRfcmVjb3JkZWRfZGVidAAAAAAACwAAAAAAAAAWb2xkX3dlaWdodGVkX2JhdGNoX2ZlZQAAAAAACwAAAAAAAAAab2xkX3dlaWdodGVkX3JlY29yZGVkX2RlYnQAAAAAAAsAAAAAAAAAFnJlZGlzdF9jb2xsYXRlcmFsX2dhaW4AAAAAAAsAAAAAAAAAEHJlZGlzdF9kZWJ0X2dhaW4AAAALAAAAAAAAAAt1cGZyb250X2ZlZQAAAAAL",
        "AAAAAgAAAAAAAAAAAAAAC1Ryb3ZlU3RhdHVzAAAAAAUAAAAAAAAAAAAAAAtOb25FeGlzdGVudAAAAAAAAAAAAAAAAAZBY3RpdmUAAAAAAAAAAAAAAAAABlpvbWJpZQAAAAAAAAAAAAAAAAANQ2xvc2VkQnlPd25lcgAAAAAAAAAAAAAAAAAAE0Nsb3NlZEJ5TGlxdWlkYXRpb24A",
        "AAAAAQAAAAAAAAAAAAAADE9yZGVyaW5nSGludAAAAAIAAABDTmVpZ2hib3Igd2l0aCBhbiBpbnRlcmVzdCByYXRlIGdyZWF0ZXIgdGhhbiBvciBlcXVhbCB0byB0aGlzIHRyb3ZlLgAAAAAHbmV4dF9pZAAAAAPoAAAABAAAAEBOZWlnaGJvciB3aXRoIGFuIGludGVyZXN0IHJhdGUgbGVzcyB0aGFuIG9yIGVxdWFsIHRvIHRoaXMgdHJvdmUuAAAAC3ByZXZpb3VzX2lkAAAAA+gAAAAE",
        "AAAAAQAAANdPbmUgYm91bmRlZCBtYW5hZ2VtZW50LWZlZSBwYXlvdXQgc2V0dGxlZCB3aGlsZSBhIHRyb3ZlIG1vdmVzIGJldHdlZW4KYmF0Y2ggYW5kIGluZGl2aWR1YWwgYWNjb3VudGluZy4gQSBiYXRjaCBzd2l0Y2ggY2FuIGludm9sdmUgYXQgbW9zdCB0aGUKb2xkIGFuZCBuZXcgbWFuYWdlcnMsIHNvIGNhbGxlcnMgbXVzdCBuZXZlciBzdXBwbHkgbW9yZSB0aGFuIHR3byBlbnRyaWVzLgAAAAAAAAAADkJhdGNoRmVlUGF5b3V0AAAAAAACAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAB21hbmFnZXIAAAAAEw==",
        "AAAAAQAAALpTaGFyZWQgaWRlbnRpdHkgdHVwbGUgZm9yIHRoZSB0cm92ZSBhbmQgcG9saWN5IGNvbnRyYWN0cyB0aGF0IG11c3QgYWdyZWUKb24gb25lIGJyYW5jaC4gS2VlcGluZyBpdCB0eXBlZCBhdm9pZHMgbG9uZywgb3JkZXItc2Vuc2l0aXZlIGFkZHJlc3MgbGlzdHMKYXQgZGVwbG95bWVudCB2ZXJpZmljYXRpb24gYm91bmRhcmllcy4AAAAAAAAAAAAOQ29yZUNvbXBvbmVudHMAAAAAAAgAAAAAAAAAC2FjdGl2ZV9wb29sAAAAABMAAAAAAAAAE2JvcnJvd2VyX29wZXJhdGlvbnMAAAAAEwAAAAAAAAAXY29sbGF0ZXJhbF9zdXJwbHVzX3Bvb2wAAAAAEwAAAAAAAAAMZGVmYXVsdF9wb29sAAAAEwAAAAAAAAAMcHJpY2Vfb3JhY2xlAAAAEwAAAAAAAAATc3Rhcl91c2RfY29udHJvbGxlcgAAAAATAAAAAAAAAA10cm92ZV9tYW5hZ2VyAAAAAAAAEwAAAAAAAAAJdHJvdmVfbmZ0AAAAAAAAEw==",
        "AAAAAQAAAEhJbW11dGFibGUgcmlzayBib3VuZGFyeSB1c2VkIGJ5IHRoZSBmaXJzdCBzaW5nbGUtY29sbGF0ZXJhbCB0cm92ZSBzbGljZS4AAAAAAAAADlJpc2tQYXJhbWV0ZXJzAAAAAAAUAAAANkFkZGl0aW9uYWwgY29sbGF0ZXJhbC1yYXRpbyBidWZmZXIgZm9yIGJhdGNoZWQgdHJvdmVzLgAAAAAAHWJhdGNoX2NvbGxhdGVyYWxfcmF0aW9fYnVmZmVyAAAAAAAACwAAAAAAAAAXY29sbGF0ZXJhbF9nYXNfY29tcF9jYXAAAAAACwAAAIpNdXN0IGVxdWFsIGBDT0xMQVRFUkFMX0dBU19DT01QRU5TQVRJT05fRElWSVNPUmAuIEl0IHJlbWFpbnMgaW4gdGhlCnNlcmlhbGl6ZWQgcGFyYW1ldGVyIHNldCBmb3IgQUJJIGNvbXBhdGliaWxpdHksIGJ1dCBpcyBub3QgZ292ZXJuYWJsZS4AAAAAABtjb2xsYXRlcmFsX2dhc19jb21wX2Rpdmlzb3IAAAAACwAAADlTeXN0ZW0gY3JpdGljYWwgY29sbGF0ZXJhbCByYXRpbywgc2NhbGVkIGJ5IGBSQVRFX1NDQUxFYC4AAAAAAAAZY3JpdGljYWxfY29sbGF0ZXJhbF9yYXRpbwAAAAAAAAsAAAA0TWF4aW11bSBhZ2dyZWdhdGUgYWN0aXZlIGRlYnQgaW4gc3RhclVTRCBiYXNlIHVuaXRzLgAAAAhkZWJ0X2NhcAAAAAsAAAAAAAAAGmxpcXVpZGF0aW9uX3BlbmFsdHlfcmVkaXN0AAAAAAALAAAAAAAAABZsaXF1aWRhdGlvbl9wZW5hbHR5X3NwAAAAAAALAAAAAAAAABhtYXhpbXVtX2FubnVhbF9iYXRjaF9mZWUAAAALAAAAAAAAABxtYXhpbXVtX2FubnVhbF9pbnRlcmVzdF9yYXRlAAAACwAAAAAAAAAcbWluaW11bV9hbm51YWxfaW50ZXJlc3RfcmF0ZQAAAAsAAAAxTWluaW11bSBjb2xsYXRlcmFsIHJhdGlvLCBzY2FsZWQgYnkgYFJBVEVfU0NBTEVgLgAAAAAAABhtaW5pbXVtX2NvbGxhdGVyYWxfcmF0aW8AAAALAAAAMk1pbmltdW0gbm9uLXplcm8gdHJvdmUgZGVidCBpbiBzdGFyVVNEIGJhc2UgdW5pdHMuAAAAAAAMbWluaW11bV9kZWJ0AAAACwAAAAAAAAAabWluaW11bV9yYXRlX2NoYW5nZV9wZXJpb2QAAAAAAAYAAAAAAAAAHm1pbmltdW1fc3RhYmlsaXR5X3Bvb2xfYmFsYW5jZQAAAAAACwAAAAAAAAAUcmF0ZV9jaGFuZ2VfY29vbGRvd24AAAAGAAAAAAAAABRyZWRlbXB0aW9uX2ZlZV9mbG9vcgAAAAsAAAA4SXJyZXZlcnNpYmxlIHNodXRkb3duIHRocmVzaG9sZCwgc2NhbGVkIGJ5IGBSQVRFX1NDQUxFYC4AAAAZc2h1dGRvd25fY29sbGF0ZXJhbF9yYXRpbwAAAAAAAAsAAAAAAAAAGnN0YWJpbGl0eV9wb29sX3lpZWxkX3NwbGl0AAAAAAALAAAAAAAAABd1cGZyb250X2ludGVyZXN0X3BlcmlvZAAAAAAGAAAAAAAAABd1cmdlbnRfcmVkZW1wdGlvbl9ib251cwAAAAAL",
        "AAAAAQAAAAAAAAAAAAAAEENsb3NlVHJvdmVSZXN1bHQAAAADAAAAAAAAAApjb2xsYXRlcmFsAAAAAAALAAAAAAAAAARkZWJ0AAAACwAAAAAAAAAFb3duZXIAAAAAAAAT",
        "AAAAAQAAAAAAAAAAAAAAEEludGVyZXN0RGVsZWdhdGUAAAAEAAAAAAAAAAdhY2NvdW50AAAAABMAAAAAAAAADG1heGltdW1fcmF0ZQAAAAsAAAAAAAAAFW1pbmltdW1fY2hhbmdlX3BlcmlvZAAAAAAAAAYAAAAAAAAADG1pbmltdW1fcmF0ZQAAAAs=",
        "AAAAAQAAAAAAAAAAAAAAEE9wZW5Ucm92ZVJlcXVlc3QAAAAHAAAAAAAAABRhbm51YWxfaW50ZXJlc3RfcmF0ZQAAAAsAAAAAAAAADWJhdGNoX21hbmFnZXIAAAAAAAPoAAAAEwAAADpzdGFyVVNEIGRlbGl2ZXJlZCB0byB0aGUgb3duZXIsIGV4Y2x1ZGluZyB0aGUgdXBmcm9udCBmZWUuAAAAAAAPYm9ycm93ZWRfYW1vdW50AAAAAAsAAAAAAAAAEWNvbGxhdGVyYWxfYW1vdW50AAAAAAAACwAAAAAAAAANb3JkZXJpbmdfaGludAAAAAAAB9AAAAAMT3JkZXJpbmdIaW50AAAAAAAAAAVvd25lcgAAAAAAABMAAAAAAAAAC3VwZnJvbnRfZmVlAAAAAAs=",
        "AAAAAQAAAAAAAAAAAAAAEFJlZGVtcHRpb25SZXN1bHQAAAAFAAAAAAAAAA5jb2xsYXRlcmFsX2ZlZQAAAAAACwAAAAAAAAAPY29sbGF0ZXJhbF9zZW50AAAAAAsAAAAAAAAACml0ZXJhdGlvbnMAAAAAAAQAAAAAAAAADXJlZGVlbWVkX2RlYnQAAAAAAAALAAAAAAAAAA5yZXF1ZXN0ZWRfZGVidAAAAAAACw==",
        "AAAAAQAAAAAAAAAAAAAAEUxpcXVpZGF0aW9uVG90YWxzAAAAAAAABwAAAAAAAAAXY29sbGF0ZXJhbF9jb21wZW5zYXRpb24AAAAACwAAAAAAAAAYY29sbGF0ZXJhbF9yZWRpc3RyaWJ1dGVkAAAACwAAAAAAAAASY29sbGF0ZXJhbF9zdXJwbHVzAAAAAAALAAAAAAAAABBjb2xsYXRlcmFsX3RvX3NwAAAACwAAAAAAAAALZGVidF9vZmZzZXQAAAAACwAAAAAAAAASZGVidF9yZWRpc3RyaWJ1dGVkAAAAAAALAAAAAAAAABF0cm92ZXNfbGlxdWlkYXRlZAAAAAAAAAQ=",
        "AAAAAQAAAAAAAAAAAAAAEkFkanVzdFRyb3ZlUmVxdWVzdAAAAAAABQAAAAAAAAAKYWRqdXN0bWVudAAAAAAH0AAAAApBZGp1c3RtZW50AAAAAAAAAAAAD25ld19hbm51YWxfcmF0ZQAAAAPoAAAACwAAAAAAAAANb3JkZXJpbmdfaGludAAAAAAAB9AAAAAMT3JkZXJpbmdIaW50AAAAAAAAAAh0cm92ZV9pZAAAAAQAAAAAAAAAC3VwZnJvbnRfZmVlAAAAAAs=",
        "AAAAAQAAAAAAAAAAAAAAEkJhdGNoU3dpdGNoUmVxdWVzdAAAAAAABgAAAAAAAAAYaW5kaXZpZHVhbF9pbnRlcmVzdF9yYXRlAAAACwAAAAAAAAATbWF4aW11bV91cGZyb250X2ZlZQAAAAALAAAAAAAAABFuZXdfYmF0Y2hfbWFuYWdlcgAAAAAAA+gAAAATAAAAAAAAAA1vcmRlcmluZ19oaW50AAAAAAAH0AAAAAxPcmRlcmluZ0hpbnQAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAIdHJvdmVfaWQAAAAE",
        "AAAAAQAAAAAAAAAAAAAAEkJhdGNoVXBkYXRlUmVxdWVzdAAAAAAABQAAAAAAAAAUYW5udWFsX2ludGVyZXN0X3JhdGUAAAALAAAAAAAAABVhbm51YWxfbWFuYWdlbWVudF9mZWUAAAAAAAALAAAAAAAAAAdtYW5hZ2VyAAAAABMAAAAAAAAAE21heGltdW1fdXBmcm9udF9mZWUAAAAACwAAAAAAAAAOb3JkZXJpbmdfaGludHMAAAAAA+oAAAfQAAAADE9yZGVyaW5nSGludA==",
        "AAAAAQAAAAAAAAAAAAAAFEludGVyZXN0QmF0Y2hNYW5hZ2VyAAAABAAAAAAAAAAHbWFuYWdlcgAAAAATAAAAAAAAAAxtYXhpbXVtX3JhdGUAAAALAAAAAAAAABVtaW5pbXVtX2NoYW5nZV9wZXJpb2QAAAAAAAAGAAAAAAAAAAxtaW5pbXVtX3JhdGUAAAAL",
        "AAAAAQAAAAAAAAAAAAAAGEJvcnJvd2VyT3BlblRyb3ZlUmVxdWVzdAAAAAcAAAAAAAAAFGFubnVhbF9pbnRlcmVzdF9yYXRlAAAACwAAAAAAAAANYmF0Y2hfbWFuYWdlcgAAAAAAA+gAAAATAAAAAAAAAA9ib3Jyb3dlZF9hbW91bnQAAAAACwAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAAAAABNtYXhpbXVtX3VwZnJvbnRfZmVlAAAAAAsAAAAAAAAADW9yZGVyaW5nX2hpbnQAAAAAAAfQAAAADE9yZGVyaW5nSGludAAAAAAAAAAFb3duZXIAAAAAAAAT",
        "AAAAAQAAAAAAAAAAAAAAGkJvcnJvd2VyQWRqdXN0VHJvdmVSZXF1ZXN0AAAAAAAGAAAAAAAAAAphZGp1c3RtZW50AAAAAAfQAAAACkFkanVzdG1lbnQAAAAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAABNtYXhpbXVtX3VwZnJvbnRfZmVlAAAAAAsAAAAAAAAAD25ld19hbm51YWxfcmF0ZQAAAAPoAAAACwAAAAAAAAANb3JkZXJpbmdfaGludAAAAAAAB9AAAAAMT3JkZXJpbmdIaW50AAAAAAAAAAh0cm92ZV9pZAAAAAQ=",
        "AAAAAQAAANNJbW11dGFibGUgY29tcG9uZW50IGFkZHJlc3NlcyByZWdpc3RlcmVkIGZvciBvbmUgY29sbGF0ZXJhbCBicmFuY2guCgpUaGlzIEFCSSB0eXBlIGxpdmVzIGluIHRoZSBzaGFyZWQgY3JhdGUgc28gY29udHJhY3RzIGNhbiBjYWxsIHRoZSByZWdpc3RyeQp3aXRob3V0IGxpbmtpbmcgdGhlIHJlZ2lzdHJ5IGNvbnRyYWN0IFdhc20gaW50byB0aGVpciBvd24gYXJ0aWZhY3QuAAAAAAAAAAAGQnJhbmNoAAAAAAAHAAAAAAAAAAthY3RpdmVfcG9vbAAAAAATAAAAAAAAABNib3Jyb3dlcl9vcGVyYXRpb25zAAAAABMAAAAAAAAADmJyYW5jaF9tYW5hZ2VyAAAAAAATAAAAAAAAAA5zdGFiaWxpdHlfcG9vbAAAAAAAEwAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAAAAAA10cm92ZV9tYW5hZ2VyAAAAAAAAEwAAAAAAAAAJdHJvdmVfbmZ0AAAAAAAAEw==" ]),
      options
    )
  }
  public readonly fromJSON = {
    admin: this.txFromJSON<Result<string>>,
        asset: this.txFromJSON<Result<string>>,
        price: this.txFromJSON<Result<PriceData>>,
        quote: this.txFromJSON<string>,
        max_age: this.txFromJSON<Result<u64>>,
        primary: this.txFromJSON<Result<OracleSource>>,
        version: this.txFromJSON<u32>,
        decimals: this.txFromJSON<u32>,
        secondary: this.txFromJSON<Result<OracleSource>>,
        extend_ttl: this.txFromJSON<null>,
        max_deviation: this.txFromJSON<Result<i128>>,
        cancel_upgrade: this.txFromJSON<Result<void>>,
        source_max_age: this.txFromJSON<Result<u64>>,
        execute_upgrade: this.txFromJSON<Result<void>>,
        last_good_price: this.txFromJSON<Result<PriceData>>,
        pending_upgrade: this.txFromJSON<Option<PendingUpgrade>>,
        propose_upgrade: this.txFromJSON<Result<void>>,
        storage_version: this.txFromJSON<Result<u32>>,
        upgrade_timelock: this.txFromJSON<u64>,
        report_terminal_failure: this.txFromJSON<Result<u64>>
  }
}
