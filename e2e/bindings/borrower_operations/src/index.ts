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
  Timepoint,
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
  1: {message:"NotInitialized"},
  2: {message:"InvalidAdmin"},
  3: {message:"InvalidAsset"},
  4: {message:"NotAdmin"},
  5: {message:"ComponentsAlreadyBound"},
  6: {message:"ComponentsNotBound"},
  7: {message:"InvalidComponent"},
  8: {message:"ComponentRelationshipMismatch"},
  9: {message:"InvalidAmount"},
  10: {message:"InvalidAdjustment"},
  11: {message:"NotTroveOwner"},
  12: {message:"TroveNotActive"},
  13: {message:"MintingDebtPaused"},
  14: {message:"ProtocolShutdown"},
  15: {message:"InvalidInterestRate"},
  16: {message:"UpfrontFeeTooHigh"},
  17: {message:"BelowMinimumDebt"},
  18: {message:"BelowMinimumCollateralRatio"},
  19: {message:"BelowCriticalCollateralRatio"},
  20: {message:"DebtCapExceeded"},
  21: {message:"ArithmeticOverflow"},
  22: {message:"UnauthorizedInterestManager"},
  23: {message:"DelegateRangeInvalid"},
  24: {message:"RateChangeTooSoon"},
  25: {message:"BatchManagerAlreadyRegistered"},
  26: {message:"BatchManagerNotRegistered"},
  27: {message:"BatchFeeCanOnlyDecrease"},
  28: {message:"InvalidBatchManager"},
  29: {message:"NoPendingUpgrade"},
  30: {message:"InvalidUpgradeWasmHash"},
  31: {message:"UpgradeTimelockNotElapsed"},
  32: {message:"UpgradeArithmeticOverflow"},
  33: {message:"BatchShareRatioNotExceeded"},
  34: {message:"BootstrapAdminOnly"},
  35: {message:"MaximumDebtExceeded"},
  36: {message:"NewPriceFeedFailureDetected"}
}


export interface Roles {
  active_pool: string;
  branch_manager: string;
  collateral_surplus_pool: string;
  default_pool: string;
  price_feed: string;
  star_usd_controller: string;
  trove_manager: string;
  trove_nft: string;
}








/**
 * Normalized price returned by every Lucent-compatible price feed.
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
 * A fetch may transition the branch to permanent final-unwind mode. Borrower
 * openings/adjustments must reject a newly detected failure; exits may finish.
 */
export interface PriceFetch {
  new_failure: boolean;
  price: PriceData;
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
 * Existing pool debt and accounted collateral, read in one invocation.
 */
export interface PoolTotals {
  collateral: i128;
  debt: i128;
}


/**
 * One-ledger snapshot of the branch data needed to allocate a redemption.
 * Keeping these values in one call avoids repeated Wasm instantiation and
 * makes every value in the registry quote internally consistent.
 */
export interface RedemptionBranchState {
  /**
 * This invocation committed a new price-feed-failure shutdown.
 */
new_shutdown: boolean;
  price: i128;
  redeemable: boolean;
  redemption_fee_floor: i128;
  total_debt: i128;
  unbacked_debt: i128;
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
  price_feed: string;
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
   * Construct and simulate a open_trove transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  open_trove: ({request}: {request: BorrowerOpenTroveRequest}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Trove>>>

  /**
   * Construct and simulate a close_trove transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  close_trove: ({owner, trove_id, maximum_debt}: {owner: string, trove_id: u32, maximum_debt: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<CloseTroveResult>>>

  /**
   * Construct and simulate a adjust_trove transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  adjust_trove: ({request}: {request: BorrowerAdjustTroveRequest}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Trove>>>

  /**
   * Construct and simulate a claim_surplus transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  claim_surplus: ({owner}: {owner: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a on_liquidated transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  on_liquidated: ({operator, trove_id}: {operator: string, trove_id: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a on_trove_transfer transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Called atomically by the branch Trove NFT after ownership changes.
   * Owner-specific rate delegation never follows the trove to a buyer.
   */
  on_trove_transfer: ({operator, trove_id, from, to}: {operator: string, trove_id: u32, from: string, to: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a extend_ttl transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  extend_ttl: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a extend_trove_ttl transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless keeper entrypoint for every persistent record tied to a
   * trove across BorrowerOperations, TroveManager, TroveNFT, and the
   * ordering contract. Batched troves also maintain the shared batch
   * accounting, member list, and BorrowerOperations manager configuration.
   */
  extend_trove_ttl: ({trove_id}: {trove_id: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a bind_components transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  bind_components: ({admin, roles}: {admin: string, roles: Roles}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a switch_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  switch_batch: ({request}: {request: BatchSwitchRequest}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Trove>>>

  /**
   * Construct and simulate a kick_from_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  kick_from_batch: ({caller, trove_id, ordering_hint}: {caller: string, trove_id: u32, ordering_hint: OrderingHint}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Trove>>>

  /**
   * Construct and simulate a set_batch_parameters transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_batch_parameters: ({request}: {request: BatchUpdateRequest}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Batch>>>

  /**
   * Construct and simulate a set_interest_delegate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_interest_delegate: ({owner, trove_id, delegate, minimum_rate, maximum_rate, minimum_change_period}: {owner: string, trove_id: u32, delegate: string, minimum_rate: i128, maximum_rate: i128, minimum_change_period: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_batch_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  register_batch_manager: ({manager, minimum_rate, maximum_rate, minimum_change_period, annual_rate, annual_management_fee}: {manager: string, minimum_rate: i128, maximum_rate: i128, minimum_change_period: u64, annual_rate: i128, annual_management_fee: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a remove_interest_delegate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  remove_interest_delegate: ({owner, trove_id}: {owner: string, trove_id: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a roles transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  roles: (options?: MethodOptions) => Promise<AssembledTransaction<Result<Roles>>>

  /**
   * Construct and simulate a version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a star_usd_sac transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  star_usd_sac: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a collateral_sac transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  collateral_sac: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a risk_parameters transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  risk_parameters: (options?: MethodOptions) => Promise<AssembledTransaction<Result<RiskParameters>>>

  /**
   * Construct and simulate a storage_version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  storage_version: (options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a components_bound transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  components_bound: (options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a interest_delegate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  interest_delegate: ({trove_id}: {trove_id: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Option<InterestDelegate>>>

  /**
   * Construct and simulate a matches_components transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  matches_components: ({components, branch_manager}: {components: CoreComponents, branch_manager: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<boolean>>>

  /**
   * Construct and simulate a interest_batch_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  interest_batch_manager: ({manager}: {manager: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<InterestBatchManager>>>

  /**
   * Construct and simulate a cancel_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_upgrade: ({admin}: {admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a execute_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  execute_upgrade: ({admin, new_wasm_hash}: {admin: string, new_wasm_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a pending_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_upgrade: (options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingUpgrade>>>

  /**
   * Construct and simulate a propose_upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  propose_upgrade: ({admin, new_wasm_hash}: {admin: string, new_wasm_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a upgrade_timelock transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  upgrade_timelock: (options?: MethodOptions) => Promise<AssembledTransaction<u64>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, collateral, star_usd}: {admin: string, collateral: string, star_usd: string},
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
    return ContractClient.deploy({admin, collateral, star_usd}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAAAAAAAAAAAKb3Blbl90cm92ZQAAAAAAAQAAAAAAAAAHcmVxdWVzdAAAAAfQAAAAGEJvcnJvd2VyT3BlblRyb3ZlUmVxdWVzdAAAAAEAAAPpAAAH0AAAAAVUcm92ZQAAAAAAAAM=",
        "AAAAAAAAAAAAAAALY2xvc2VfdHJvdmUAAAAAAwAAAAAAAAAFb3duZXIAAAAAAAATAAAAAAAAAAh0cm92ZV9pZAAAAAQAAAAAAAAADG1heGltdW1fZGVidAAAAAsAAAABAAAD6QAAB9AAAAAQQ2xvc2VUcm92ZVJlc3VsdAAAAAM=",
        "AAAAAAAAAAAAAAAMYWRqdXN0X3Ryb3ZlAAAAAQAAAAAAAAAHcmVxdWVzdAAAAAfQAAAAGkJvcnJvd2VyQWRqdXN0VHJvdmVSZXF1ZXN0AAAAAAABAAAD6QAAB9AAAAAFVHJvdmUAAAAAAAAD",
        "AAAAAAAAAAAAAAANY2xhaW1fc3VycGx1cwAAAAAAAAEAAAAAAAAABW93bmVyAAAAAAAAEwAAAAEAAAPpAAAACwAAAAM=",
        "AAAAAAAAAAAAAAANb25fbGlxdWlkYXRlZAAAAAAAAAIAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAIdHJvdmVfaWQAAAAEAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAIVDYWxsZWQgYXRvbWljYWxseSBieSB0aGUgYnJhbmNoIFRyb3ZlIE5GVCBhZnRlciBvd25lcnNoaXAgY2hhbmdlcy4KT3duZXItc3BlY2lmaWMgcmF0ZSBkZWxlZ2F0aW9uIG5ldmVyIGZvbGxvd3MgdGhlIHRyb3ZlIHRvIGEgYnV5ZXIuAAAAAAAAEW9uX3Ryb3ZlX3RyYW5zZmVyAAAAAAAABAAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAAAAAAh0cm92ZV9pZAAAAAQAAAAAAAAABGZyb20AAAATAAAAAAAAAAJ0bwAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAKZXh0ZW5kX3R0bAAAAAAAAAAAAAA=",
        "AAAAAAAAAQ9QZXJtaXNzaW9ubGVzcyBrZWVwZXIgZW50cnlwb2ludCBmb3IgZXZlcnkgcGVyc2lzdGVudCByZWNvcmQgdGllZCB0byBhCnRyb3ZlIGFjcm9zcyBCb3Jyb3dlck9wZXJhdGlvbnMsIFRyb3ZlTWFuYWdlciwgVHJvdmVORlQsIGFuZCB0aGUKb3JkZXJpbmcgY29udHJhY3QuIEJhdGNoZWQgdHJvdmVzIGFsc28gbWFpbnRhaW4gdGhlIHNoYXJlZCBiYXRjaAphY2NvdW50aW5nLCBtZW1iZXIgbGlzdCwgYW5kIEJvcnJvd2VyT3BlcmF0aW9ucyBtYW5hZ2VyIGNvbmZpZ3VyYXRpb24uAAAAABBleHRlbmRfdHJvdmVfdHRsAAAAAQAAAAAAAAAIdHJvdmVfaWQAAAAEAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAMAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAKY29sbGF0ZXJhbAAAAAAAEwAAAAAAAAAIc3Rhcl91c2QAAAATAAAAAA==",
        "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAAJAAAAAAAAAAOTm90SW5pdGlhbGl6ZWQAAAAAAAEAAAAAAAAADEludmFsaWRBZG1pbgAAAAIAAAAAAAAADEludmFsaWRBc3NldAAAAAMAAAAAAAAACE5vdEFkbWluAAAABAAAAAAAAAAWQ29tcG9uZW50c0FscmVhZHlCb3VuZAAAAAAABQAAAAAAAAASQ29tcG9uZW50c05vdEJvdW5kAAAAAAAGAAAAAAAAABBJbnZhbGlkQ29tcG9uZW50AAAABwAAAAAAAAAdQ29tcG9uZW50UmVsYXRpb25zaGlwTWlzbWF0Y2gAAAAAAAAIAAAAAAAAAA1JbnZhbGlkQW1vdW50AAAAAAAACQAAAAAAAAARSW52YWxpZEFkanVzdG1lbnQAAAAAAAAKAAAAAAAAAA1Ob3RUcm92ZU93bmVyAAAAAAAACwAAAAAAAAAOVHJvdmVOb3RBY3RpdmUAAAAAAAwAAAAAAAAAEU1pbnRpbmdEZWJ0UGF1c2VkAAAAAAAADQAAAAAAAAAQUHJvdG9jb2xTaHV0ZG93bgAAAA4AAAAAAAAAE0ludmFsaWRJbnRlcmVzdFJhdGUAAAAADwAAAAAAAAARVXBmcm9udEZlZVRvb0hpZ2gAAAAAAAAQAAAAAAAAABBCZWxvd01pbmltdW1EZWJ0AAAAEQAAAAAAAAAbQmVsb3dNaW5pbXVtQ29sbGF0ZXJhbFJhdGlvAAAAABIAAAAAAAAAHEJlbG93Q3JpdGljYWxDb2xsYXRlcmFsUmF0aW8AAAATAAAAAAAAAA9EZWJ0Q2FwRXhjZWVkZWQAAAAAFAAAAAAAAAASQXJpdGhtZXRpY092ZXJmbG93AAAAAAAVAAAAAAAAABtVbmF1dGhvcml6ZWRJbnRlcmVzdE1hbmFnZXIAAAAAFgAAAAAAAAAURGVsZWdhdGVSYW5nZUludmFsaWQAAAAXAAAAAAAAABFSYXRlQ2hhbmdlVG9vU29vbgAAAAAAABgAAAAAAAAAHUJhdGNoTWFuYWdlckFscmVhZHlSZWdpc3RlcmVkAAAAAAAAGQAAAAAAAAAZQmF0Y2hNYW5hZ2VyTm90UmVnaXN0ZXJlZAAAAAAAABoAAAAAAAAAF0JhdGNoRmVlQ2FuT25seURlY3JlYXNlAAAAABsAAAAAAAAAE0ludmFsaWRCYXRjaE1hbmFnZXIAAAAAHAAAAAAAAAAQTm9QZW5kaW5nVXBncmFkZQAAAB0AAAAAAAAAFkludmFsaWRVcGdyYWRlV2FzbUhhc2gAAAAAAB4AAAAAAAAAGVVwZ3JhZGVUaW1lbG9ja05vdEVsYXBzZWQAAAAAAAAfAAAAAAAAABlVcGdyYWRlQXJpdGhtZXRpY092ZXJmbG93AAAAAAAAIAAAAAAAAAAaQmF0Y2hTaGFyZVJhdGlvTm90RXhjZWVkZWQAAAAAACEAAAAAAAAAEkJvb3RzdHJhcEFkbWluT25seQAAAAAAIgAAAAAAAAATTWF4aW11bURlYnRFeGNlZWRlZAAAAAAjAAAAAAAAABtOZXdQcmljZUZlZWRGYWlsdXJlRGV0ZWN0ZWQAAAAAJA==",
        "AAAAAQAAAAAAAAAAAAAABVJvbGVzAAAAAAAACAAAAAAAAAALYWN0aXZlX3Bvb2wAAAAAEwAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAABMAAAAAAAAAF2NvbGxhdGVyYWxfc3VycGx1c19wb29sAAAAABMAAAAAAAAADGRlZmF1bHRfcG9vbAAAABMAAAAAAAAACnByaWNlX2ZlZWQAAAAAABMAAAAAAAAAE3N0YXJfdXNkX2NvbnRyb2xsZXIAAAAAEwAAAAAAAAANdHJvdmVfbWFuYWdlcgAAAAAAABMAAAAAAAAACXRyb3ZlX25mdAAAAAAAABM=",
        "AAAAAAAAAAAAAAAPYmluZF9jb21wb25lbnRzAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAFcm9sZXMAAAAAAAfQAAAABVJvbGVzAAAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAABQAAAAAAAAAAAAAAC0luaXRpYWxpemVkAAAAAAIAAAATYm9ycm93ZXJfb3BlcmF0aW9ucwAAAAALaW5pdGlhbGl6ZWQAAAAAAwAAAAAAAAAKY29sbGF0ZXJhbAAAAAAAEwAAAAAAAAAAAAAACHN0YXJfdXNkAAAAEwAAAAAAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAD0NvbXBvbmVudHNCb3VuZAAAAAACAAAAE2JvcnJvd2VyX29wZXJhdGlvbnMAAAAABWJvdW5kAAAAAAAAAQAAAAAAAAAFcm9sZXMAAAAAAAfQAAAABVJvbGVzAAAAAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAD0RlbGVnYXRlQ2hhbmdlZAAAAAACAAAACGludGVyZXN0AAAACGRlbGVnYXRlAAAAAgAAAAAAAAAIdHJvdmVfaWQAAAAEAAAAAQAAAAAAAAAIZGVsZWdhdGUAAAPoAAAH0AAAABBJbnRlcmVzdERlbGVnYXRlAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAFkJhdGNoTWFuYWdlclJlZ2lzdGVyZWQAAAAAAAIAAAAIaW50ZXJlc3QAAAANYmF0Y2hfbWFuYWdlcgAAAAAAAAIAAAAAAAAAB21hbmFnZXIAAAAAEwAAAAEAAAAAAAAADWNvbmZpZ3VyYXRpb24AAAAAAAfQAAAAFEludGVyZXN0QmF0Y2hNYW5hZ2VyAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAFkJhdGNoTWVtYmVyc2hpcENoYW5nZWQAAAAAAAIAAAAIaW50ZXJlc3QAAAAQYmF0Y2hfbWVtYmVyc2hpcAAAAAUAAAAAAAAACHRyb3ZlX2lkAAAABAAAAAEAAAAAAAAACWluaXRpYXRvcgAAAAAAABMAAAAAAAAAAAAAAAtvbGRfbWFuYWdlcgAAAAPoAAAAEwAAAAAAAAAAAAAAC25ld19tYW5hZ2VyAAAAA+gAAAATAAAAAAAAAAAAAAALdXBmcm9udF9mZWUAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFkJhdGNoUGFyYW1ldGVyc1VwZGF0ZWQAAAAAAAIAAAAIaW50ZXJlc3QAAAAQYmF0Y2hfcGFyYW1ldGVycwAAAAMAAAAAAAAAB21hbmFnZXIAAAAAEwAAAAEAAAAAAAAABWJhdGNoAAAAAAAH0AAAAAVCYXRjaAAAAAAAAAAAAAAAAAAAC3VwZnJvbnRfZmVlAAAAAAsAAAAAAAAAAg==",
        "AAAAAAAAAAAAAAAMc3dpdGNoX2JhdGNoAAAAAQAAAAAAAAAHcmVxdWVzdAAAAAfQAAAAEkJhdGNoU3dpdGNoUmVxdWVzdAAAAAAAAQAAA+kAAAfQAAAABVRyb3ZlAAAAAAAAAw==",
        "AAAAAAAAAAAAAAAPa2lja19mcm9tX2JhdGNoAAAAAAMAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAIdHJvdmVfaWQAAAAEAAAAAAAAAA1vcmRlcmluZ19oaW50AAAAAAAH0AAAAAxPcmRlcmluZ0hpbnQAAAABAAAD6QAAB9AAAAAFVHJvdmUAAAAAAAAD",
        "AAAAAAAAAAAAAAAUc2V0X2JhdGNoX3BhcmFtZXRlcnMAAAABAAAAAAAAAAdyZXF1ZXN0AAAAB9AAAAASQmF0Y2hVcGRhdGVSZXF1ZXN0AAAAAAABAAAD6QAAB9AAAAAFQmF0Y2gAAAAAAAAD",
        "AAAAAAAAAAAAAAAVc2V0X2ludGVyZXN0X2RlbGVnYXRlAAAAAAAABgAAAAAAAAAFb3duZXIAAAAAAAATAAAAAAAAAAh0cm92ZV9pZAAAAAQAAAAAAAAACGRlbGVnYXRlAAAAEwAAAAAAAAAMbWluaW11bV9yYXRlAAAACwAAAAAAAAAMbWF4aW11bV9yYXRlAAAACwAAAAAAAAAVbWluaW11bV9jaGFuZ2VfcGVyaW9kAAAAAAAABgAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAWcmVnaXN0ZXJfYmF0Y2hfbWFuYWdlcgAAAAAABgAAAAAAAAAHbWFuYWdlcgAAAAATAAAAAAAAAAxtaW5pbXVtX3JhdGUAAAALAAAAAAAAAAxtYXhpbXVtX3JhdGUAAAALAAAAAAAAABVtaW5pbXVtX2NoYW5nZV9wZXJpb2QAAAAAAAAGAAAAAAAAAAthbm51YWxfcmF0ZQAAAAALAAAAAAAAABVhbm51YWxfbWFuYWdlbWVudF9mZWUAAAAAAAALAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAYcmVtb3ZlX2ludGVyZXN0X2RlbGVnYXRlAAAAAgAAAAAAAAAFb3duZXIAAAAAAAATAAAAAAAAAAh0cm92ZV9pZAAAAAQAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAAFYWRtaW4AAAAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAFcm9sZXMAAAAAAAAAAAAAAQAAA+kAAAfQAAAABVJvbGVzAAAAAAAAAw==",
        "AAAAAAAAAAAAAAAHdmVyc2lvbgAAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAAAAAAAMc3Rhcl91c2Rfc2FjAAAAAAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAAOY29sbGF0ZXJhbF9zYWMAAAAAAAAAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAAPcmlza19wYXJhbWV0ZXJzAAAAAAAAAAABAAAD6QAAB9AAAAAOUmlza1BhcmFtZXRlcnMAAAAAAAM=",
        "AAAAAAAAAAAAAAAPc3RvcmFnZV92ZXJzaW9uAAAAAAAAAAABAAAD6QAAAAQAAAAD",
        "AAAAAAAAAAAAAAAQY29tcG9uZW50c19ib3VuZAAAAAAAAAABAAAAAQ==",
        "AAAAAAAAAAAAAAARaW50ZXJlc3RfZGVsZWdhdGUAAAAAAAABAAAAAAAAAAh0cm92ZV9pZAAAAAQAAAABAAAD6AAAB9AAAAAQSW50ZXJlc3REZWxlZ2F0ZQ==",
        "AAAAAAAAAAAAAAASbWF0Y2hlc19jb21wb25lbnRzAAAAAAACAAAAAAAAAApjb21wb25lbnRzAAAAAAfQAAAADkNvcmVDb21wb25lbnRzAAAAAAAAAAAADmJyYW5jaF9tYW5hZ2VyAAAAAAATAAAAAQAAA+kAAAABAAAAAw==",
        "AAAAAAAAAAAAAAAWaW50ZXJlc3RfYmF0Y2hfbWFuYWdlcgAAAAAAAQAAAAAAAAAHbWFuYWdlcgAAAAATAAAAAQAAA+gAAAfQAAAAFEludGVyZXN0QmF0Y2hNYW5hZ2Vy",
        "AAAAAAAAAAAAAAAOY2FuY2VsX3VwZ3JhZGUAAAAAAAEAAAAAAAAABWFkbWluAAAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAPZXhlY3V0ZV91cGdyYWRlAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAANbmV3X3dhc21faGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAPcGVuZGluZ191cGdyYWRlAAAAAAAAAAABAAAD6AAAB9AAAAAOUGVuZGluZ1VwZ3JhZGUAAA==",
        "AAAAAAAAAAAAAAAPcHJvcG9zZV91cGdyYWRlAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAANbmV3X3dhc21faGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAQdXBncmFkZV90aW1lbG9jawAAAAAAAAABAAAABg==",
        "AAAAAQAAAEBOb3JtYWxpemVkIHByaWNlIHJldHVybmVkIGJ5IGV2ZXJ5IEx1Y2VudC1jb21wYXRpYmxlIHByaWNlIGZlZWQuAAAAAAAAAAlQcmljZURhdGEAAAAAAAACAAAAP1F1b3RlLWFzc2V0IHVuaXRzIHBlciB3aG9sZSBiYXNlIGFzc2V0LCBzY2FsZWQgYnkgYGRlY2ltYWxzKClgLgAAAAAFcHJpY2UAAAAAAAALAAAANkxlZGdlciB0aW1lc3RhbXAgYXQgd2hpY2ggdGhpcyB2YWx1ZSB3YXMgbGFzdCB1cGRhdGVkLgAAAAAACnVwZGF0ZWRfYXQAAAAAAAY=",
        "AAAAAQAAAJdBIGZldGNoIG1heSB0cmFuc2l0aW9uIHRoZSBicmFuY2ggdG8gcGVybWFuZW50IGZpbmFsLXVud2luZCBtb2RlLiBCb3Jyb3dlcgpvcGVuaW5ncy9hZGp1c3RtZW50cyBtdXN0IHJlamVjdCBhIG5ld2x5IGRldGVjdGVkIGZhaWx1cmU7IGV4aXRzIG1heSBmaW5pc2guAAAAAAAAAAAKUHJpY2VGZXRjaAAAAAAAAgAAAAAAAAALbmV3X2ZhaWx1cmUAAAAAAQAAAAAAAAAFcHJpY2UAAAAAAAfQAAAACVByaWNlRGF0YQAAAA==",
        "AAAAAgAAADpBc3NldCBpZGVudGlmaWVyIGRlZmluZWQgYnkgU3RlbGxhciBFY29zeXN0ZW0gUHJvcG9zYWwgNDAuAAAAAAAAAAAAClNlcDQwQXNzZXQAAAAAAAIAAAABAAAAAAAAAAdTdGVsbGFyAAAAAAEAAAATAAAAAQAAAAAAAAAFT3RoZXIAAAAAAAABAAAAEQ==",
        "AAAAAQAAACxSYXcgb2JzZXJ2YXRpb24gcmV0dXJuZWQgYnkgYSBTRVAtNDAgc291cmNlLgAAAAAAAAAOU2VwNDBQcmljZURhdGEAAAAAAAIAAAAAAAAABXByaWNlAAAAAAAACwAAAAAAAAAJdGltZXN0YW1wAAAAAAAABg==",
        "AAAAAQAAAAAAAAAAAAAAFlN0YXJVc2RCcmFuY2hPcGVyYXRvcnMAAAAAAAUAAAAAAAAAC2FjdGl2ZV9wb29sAAAAABMAAAAAAAAAE2JvcnJvd2VyX29wZXJhdGlvbnMAAAAAEwAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAABMAAAAAAAAADnN0YWJpbGl0eV9wb29sAAAAAAATAAAAAAAAAA10cm92ZV9tYW5hZ2VyAAAAAAAAEw==",
        "AAAAAQAAAAAAAAAAAAAADlBlbmRpbmdVcGdyYWRlAAAAAAACAAAAAAAAAAtwcm9wb3NlZF9hdAAAAAAGAAAAAAAAAAl3YXNtX2hhc2gAAAAAAAPuAAAAIA==",
        "AAAABQAAAAAAAAAAAAAAD1VwZ3JhZGVDYW5jZWxlZAAAAAACAAAAB3VwZ3JhZGUAAAAABmNhbmNlbAAAAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAD1VwZ3JhZGVFeGVjdXRlZAAAAAACAAAAB3VwZ3JhZGUAAAAAB2V4ZWN1dGUAAAAAAQAAAAAAAAAJd2FzbV9oYXNoAAAAAAAD7gAAACAAAAABAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAD1VwZ3JhZGVQcm9wb3NlZAAAAAACAAAAB3VwZ3JhZGUAAAAAB3Byb3Bvc2UAAAAAAgAAAAAAAAAJd2FzbV9oYXNoAAAAAAAD7gAAACAAAAABAAAAAAAAAAtwcm9wb3NlZF9hdAAAAAAGAAAAAAAAAAI=",
        "AAAAAQAAAERFeGlzdGluZyBwb29sIGRlYnQgYW5kIGFjY291bnRlZCBjb2xsYXRlcmFsLCByZWFkIGluIG9uZSBpbnZvY2F0aW9uLgAAAAAAAAAKUG9vbFRvdGFscwAAAAAAAgAAAAAAAAAKY29sbGF0ZXJhbAAAAAAACwAAAAAAAAAEZGVidAAAAAs=",
        "AAAAAQAAAM5PbmUtbGVkZ2VyIHNuYXBzaG90IG9mIHRoZSBicmFuY2ggZGF0YSBuZWVkZWQgdG8gYWxsb2NhdGUgYSByZWRlbXB0aW9uLgpLZWVwaW5nIHRoZXNlIHZhbHVlcyBpbiBvbmUgY2FsbCBhdm9pZHMgcmVwZWF0ZWQgV2FzbSBpbnN0YW50aWF0aW9uIGFuZAptYWtlcyBldmVyeSB2YWx1ZSBpbiB0aGUgcmVnaXN0cnkgcXVvdGUgaW50ZXJuYWxseSBjb25zaXN0ZW50LgAAAAAAAAAAABVSZWRlbXB0aW9uQnJhbmNoU3RhdGUAAAAAAAAGAAAAPFRoaXMgaW52b2NhdGlvbiBjb21taXR0ZWQgYSBuZXcgcHJpY2UtZmVlZC1mYWlsdXJlIHNodXRkb3duLgAAAAxuZXdfc2h1dGRvd24AAAABAAAAAAAAAAVwcmljZQAAAAAAAAsAAAAAAAAACnJlZGVlbWFibGUAAAAAAAEAAAAAAAAAFHJlZGVtcHRpb25fZmVlX2Zsb29yAAAACwAAAAAAAAAKdG90YWxfZGVidAAAAAAACwAAAAAAAAANdW5iYWNrZWRfZGVidAAAAAAAAAs=",
        "AAAAAQAAAAAAAAAAAAAABUJhdGNoAAAAAAAACAAAAAAAAAAUYW5udWFsX2ludGVyZXN0X3JhdGUAAAALAAAAAAAAABVhbm51YWxfbWFuYWdlbWVudF9mZWUAAAAAAAALAAAAAAAAAApjb2xsYXRlcmFsAAAAAAALAAAAAAAAABNsYXN0X2RlYnRfdXBkYXRlX2F0AAAAAAYAAAAAAAAAE2xhc3RfcmF0ZV9jaGFuZ2VfYXQAAAAABgAAAAAAAAAHbWFuYWdlcgAAAAATAAAAAAAAAA1yZWNvcmRlZF9kZWJ0AAAAAAAACwAAAAAAAAARdG90YWxfZGVidF9zaGFyZXMAAAAAAAAL",
        "AAAAAQAAAJNCcmFuY2gtbG9jYWwgdHJvdmUgcmVjb3JkLiBUcm92ZSBJRHMgaW50ZW50aW9uYWxseSBtYXRjaCB0aGUgYHUzMmAKaWRlbnRpZmllciByZXF1aXJlZCBieSB0aGUgU29yb2JhbiBORlQgc3RhbmRhcmQgdXNlZCBmb3IgdHJhbnNmZXJhYmxlCm93bmVyc2hpcC4AAAAAAAAAAAVUcm92ZQAAAAAAAA4AAAAAAAAAFGFubnVhbF9pbnRlcmVzdF9yYXRlAAAACwAAAAAAAAARYmF0Y2hfZGVidF9zaGFyZXMAAAAAAAALAAAAAAAAAA1iYXRjaF9tYW5hZ2VyAAAAAAAD6AAAABMAAAAAAAAACmNvbGxhdGVyYWwAAAAAAAsAAAAAAAAACmNyZWF0ZWRfYXQAAAAAAAYAAAAAAAAABGRlYnQAAAALAAAAAAAAAAJpZAAAAAAABAAAAAAAAAATbGFzdF9kZWJ0X3VwZGF0ZV9hdAAAAAAGAAAAAAAAABNsYXN0X3JhdGVfY2hhbmdlX2F0AAAAAAYAAAAAAAAAGnJld2FyZF9zbmFwc2hvdF9jb2xsYXRlcmFsAAAAAAALAAAAAAAAABRyZXdhcmRfc25hcHNob3RfZGVidAAAAAsAAAAAAAAABXN0YWtlAAAAAAAACwAAAAAAAAAGc3RhdHVzAAAAAAfQAAAAC1Ryb3ZlU3RhdHVzAAAAAAAAAAAKdXBkYXRlZF9hdAAAAAAABg==",
        "AAAAAQAAAJFPbmUgYXRvbWljIHRyb3ZlIGFkanVzdG1lbnQuIEV2ZXJ5IGZpZWxkIGlzIGFuIHVuc2lnbmVkIGVjb25vbWljIGFtb3VudApyZXByZXNlbnRlZCBhcyBhIG5vbi1uZWdhdGl2ZSBgaTEyOGA7IG9wcG9zaW5nIGZpZWxkcyBjYW5ub3QgYm90aCBiZSBzZXQuAAAAAAAAAAAAAApBZGp1c3RtZW50AAAAAAAEAAAAAAAAABJjb2xsYXRlcmFsX2RlcG9zaXQAAAAAAAsAAAAAAAAAFWNvbGxhdGVyYWxfd2l0aGRyYXdhbAAAAAAAAAsAAAAAAAAADWRlYnRfaW5jcmVhc2UAAAAAAAALAAAAAAAAAA5kZWJ0X3JlcGF5bWVudAAAAAAACw==",
        "AAAAAQAAAAAAAAAAAAAAC0xhdGVzdEJhdGNoAAAAAAYAAAAAAAAAEGFjY3J1ZWRfaW50ZXJlc3QAAAALAAAAAAAAABZhY2NydWVkX21hbmFnZW1lbnRfZmVlAAAAAAALAAAAAAAAAAViYXRjaAAAAAAAB9AAAAAFQmF0Y2gAAAAAAAAAAAAAG2RlYnRfd2l0aG91dF9yZWRpc3RyaWJ1dGlvbgAAAAALAAAAAAAAABd3ZWlnaHRlZF9tYW5hZ2VtZW50X2ZlZQAAAAALAAAAAAAAABZ3ZWlnaHRlZF9yZWNvcmRlZF9kZWJ0AAAAAAAL",
        "AAAAAQAAAAAAAAAAAAAAC0xhdGVzdFRyb3ZlAAAAAAgAAAAAAAAAHGFjY3J1ZWRfYmF0Y2hfbWFuYWdlbWVudF9mZWUAAAALAAAAAAAAABBhY2NydWVkX2ludGVyZXN0AAAACwAAAAAAAAARZW50aXJlX2NvbGxhdGVyYWwAAAAAAAALAAAAAAAAAAtlbnRpcmVfZGVidAAAAAALAAAAAAAAAB1yZWRpc3RyaWJ1dGVkX2NvbGxhdGVyYWxfZ2FpbgAAAAAAAAsAAAAAAAAAF3JlZGlzdHJpYnV0ZWRfZGVidF9nYWluAAAAAAsAAAAAAAAABXRyb3ZlAAAAAAAH0AAAAAVUcm92ZQAAAAAAAAAAAAAWd2VpZ2h0ZWRfcmVjb3JkZWRfZGVidAAAAAAACw==",
        "AAAAAQAAAAAAAAAAAAAAC1Ryb3ZlQ2hhbmdlAAAAAAwAAAAAAAAAHGFjY3J1ZWRfYmF0Y2hfbWFuYWdlbWVudF9mZWUAAAALAAAAAAAAABNjb2xsYXRlcmFsX2RlY3JlYXNlAAAAAAsAAAAAAAAAE2NvbGxhdGVyYWxfaW5jcmVhc2UAAAAACwAAAAAAAAANZGVidF9kZWNyZWFzZQAAAAAAAAsAAAAAAAAADWRlYnRfaW5jcmVhc2UAAAAAAAALAAAAAAAAABZuZXdfd2VpZ2h0ZWRfYmF0Y2hfZmVlAAAAAAALAAAAAAAAABpuZXdfd2VpZ2h0ZWRfcmVjb3JkZWRfZGVidAAAAAAACwAAAAAAAAAWb2xkX3dlaWdodGVkX2JhdGNoX2ZlZQAAAAAACwAAAAAAAAAab2xkX3dlaWdodGVkX3JlY29yZGVkX2RlYnQAAAAAAAsAAAAAAAAAFnJlZGlzdF9jb2xsYXRlcmFsX2dhaW4AAAAAAAsAAAAAAAAAEHJlZGlzdF9kZWJ0X2dhaW4AAAALAAAAAAAAAAt1cGZyb250X2ZlZQAAAAAL",
        "AAAAAgAAAAAAAAAAAAAAC1Ryb3ZlU3RhdHVzAAAAAAUAAAAAAAAAAAAAAAtOb25FeGlzdGVudAAAAAAAAAAAAAAAAAZBY3RpdmUAAAAAAAAAAAAAAAAABlpvbWJpZQAAAAAAAAAAAAAAAAANQ2xvc2VkQnlPd25lcgAAAAAAAAAAAAAAAAAAE0Nsb3NlZEJ5TGlxdWlkYXRpb24A",
        "AAAAAQAAAAAAAAAAAAAADE9yZGVyaW5nSGludAAAAAIAAABDTmVpZ2hib3Igd2l0aCBhbiBpbnRlcmVzdCByYXRlIGdyZWF0ZXIgdGhhbiBvciBlcXVhbCB0byB0aGlzIHRyb3ZlLgAAAAAHbmV4dF9pZAAAAAPoAAAABAAAAEBOZWlnaGJvciB3aXRoIGFuIGludGVyZXN0IHJhdGUgbGVzcyB0aGFuIG9yIGVxdWFsIHRvIHRoaXMgdHJvdmUuAAAAC3ByZXZpb3VzX2lkAAAAA+gAAAAE",
        "AAAAAQAAANdPbmUgYm91bmRlZCBtYW5hZ2VtZW50LWZlZSBwYXlvdXQgc2V0dGxlZCB3aGlsZSBhIHRyb3ZlIG1vdmVzIGJldHdlZW4KYmF0Y2ggYW5kIGluZGl2aWR1YWwgYWNjb3VudGluZy4gQSBiYXRjaCBzd2l0Y2ggY2FuIGludm9sdmUgYXQgbW9zdCB0aGUKb2xkIGFuZCBuZXcgbWFuYWdlcnMsIHNvIGNhbGxlcnMgbXVzdCBuZXZlciBzdXBwbHkgbW9yZSB0aGFuIHR3byBlbnRyaWVzLgAAAAAAAAAADkJhdGNoRmVlUGF5b3V0AAAAAAACAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAB21hbmFnZXIAAAAAEw==",
        "AAAAAQAAALpTaGFyZWQgaWRlbnRpdHkgdHVwbGUgZm9yIHRoZSB0cm92ZSBhbmQgcG9saWN5IGNvbnRyYWN0cyB0aGF0IG11c3QgYWdyZWUKb24gb25lIGJyYW5jaC4gS2VlcGluZyBpdCB0eXBlZCBhdm9pZHMgbG9uZywgb3JkZXItc2Vuc2l0aXZlIGFkZHJlc3MgbGlzdHMKYXQgZGVwbG95bWVudCB2ZXJpZmljYXRpb24gYm91bmRhcmllcy4AAAAAAAAAAAAOQ29yZUNvbXBvbmVudHMAAAAAAAgAAAAAAAAAC2FjdGl2ZV9wb29sAAAAABMAAAAAAAAAE2JvcnJvd2VyX29wZXJhdGlvbnMAAAAAEwAAAAAAAAAXY29sbGF0ZXJhbF9zdXJwbHVzX3Bvb2wAAAAAEwAAAAAAAAAMZGVmYXVsdF9wb29sAAAAEwAAAAAAAAAKcHJpY2VfZmVlZAAAAAAAEwAAAAAAAAATc3Rhcl91c2RfY29udHJvbGxlcgAAAAATAAAAAAAAAA10cm92ZV9tYW5hZ2VyAAAAAAAAEwAAAAAAAAAJdHJvdmVfbmZ0AAAAAAAAEw==",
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
    open_trove: this.txFromJSON<Result<Trove>>,
        close_trove: this.txFromJSON<Result<CloseTroveResult>>,
        adjust_trove: this.txFromJSON<Result<Trove>>,
        claim_surplus: this.txFromJSON<Result<i128>>,
        on_liquidated: this.txFromJSON<Result<void>>,
        on_trove_transfer: this.txFromJSON<Result<void>>,
        extend_ttl: this.txFromJSON<null>,
        extend_trove_ttl: this.txFromJSON<Result<void>>,
        bind_components: this.txFromJSON<Result<void>>,
        switch_batch: this.txFromJSON<Result<Trove>>,
        kick_from_batch: this.txFromJSON<Result<Trove>>,
        set_batch_parameters: this.txFromJSON<Result<Batch>>,
        set_interest_delegate: this.txFromJSON<Result<void>>,
        register_batch_manager: this.txFromJSON<Result<void>>,
        remove_interest_delegate: this.txFromJSON<Result<void>>,
        admin: this.txFromJSON<Result<string>>,
        roles: this.txFromJSON<Result<Roles>>,
        version: this.txFromJSON<u32>,
        star_usd_sac: this.txFromJSON<Result<string>>,
        collateral_sac: this.txFromJSON<Result<string>>,
        risk_parameters: this.txFromJSON<Result<RiskParameters>>,
        storage_version: this.txFromJSON<Result<u32>>,
        components_bound: this.txFromJSON<boolean>,
        interest_delegate: this.txFromJSON<Option<InterestDelegate>>,
        matches_components: this.txFromJSON<Result<boolean>>,
        interest_batch_manager: this.txFromJSON<Option<InterestBatchManager>>,
        cancel_upgrade: this.txFromJSON<Result<void>>,
        execute_upgrade: this.txFromJSON<Result<void>>,
        pending_upgrade: this.txFromJSON<Option<PendingUpgrade>>,
        propose_upgrade: this.txFromJSON<Result<void>>,
        upgrade_timelock: this.txFromJSON<u64>
  }
}