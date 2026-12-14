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
  1: {message:"AlreadyInitialized"},
  2: {message:"NotInitialized"},
  3: {message:"NotLucentAdmin"},
  4: {message:"BranchFactoryNotSet"},
  5: {message:"NotBranchFactory"},
  6: {message:"MaxCollateralsReached"},
  7: {message:"TokenAlreadyRegistered"},
  8: {message:"TokenNotRegistered"},
  9: {message:"InvalidIndex"},
  12: {message:"NoPendingUpgrade"},
  13: {message:"InvalidUpgradeWasmHash"},
  14: {message:"UpgradeTimelockNotElapsed"},
  15: {message:"BranchFactoryAlreadySet"},
  16: {message:"InvalidBranchFactory"},
  17: {message:"InvalidCollateralToken"},
  18: {message:"InvalidBranchComponent"},
  19: {message:"InvalidBranchConfiguration"},
  20: {message:"BranchProposalAlreadyExists"},
  21: {message:"BranchProposalNotFound"},
  22: {message:"BranchActivationTimelockNotElapsed"},
  24: {message:"ComponentAlreadyRegistered"},
  25: {message:"NoPendingLucentAdmin"},
  26: {message:"NotPendingLucentAdmin"},
  27: {message:"InvalidLucentAdmin"},
  28: {message:"InvalidStarUSD"},
  29: {message:"ArithmeticOverflow"},
  30: {message:"InvalidRegistryState"},
  31: {message:"InvalidRedemptionAmount"},
  32: {message:"InvalidMaximumFee"},
  33: {message:"NoRedeemableDebt"},
  34: {message:"InvalidStarUSDController"},
  35: {message:"RedemptionIterationsTooHigh"},
  36: {message:"DuplicateInitialCollateral"},
  37: {message:"InvalidPauseGuardian"},
  38: {message:"NotPauseGuardian"},
  39: {message:"InvalidBranchBatch"},
  40: {message:"NoBranchesRegistered"}
}


/**
 * Branch awaiting the registry-level activation delay.
 */
export interface PendingBranch {
  branch: Branch;
  executable_at: u64;
  proposed_at: u64;
}


/**
 * Cursor returned by a bounded all-branch minting-policy invocation.
 */
export interface AllBranchesBatchResult {
  branches_processed: u32;
  /**
 * True when this slice reached the current end of the token list. It does
 * not prove that a caller started at zero or that earlier branches remain
 * in the requested state; operators must verify every branch.
 */
end_reached: boolean;
  next_index: u32;
}


export interface RegistryRedemptionResult {
  allocated_debt: i128;
  /**
 * Number of branches that canceled a non-zero amount of debt. Branches
 * inspected without filling any debt are intentionally not counted.
 */
branches_used: u32;
  collateral_fee: i128;
  collateral_sent: i128;
  redeemed_debt: i128;
  requested_debt: i128;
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
   * Construct and simulate a base_rate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  base_rate: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a decayed_base_rate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  decayed_base_rate: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a redeem_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  redeem_collateral: ({redeemer, amount, maximum_fee, max_iterations}: {redeemer: string, amount: i128, maximum_fee: i128, max_iterations: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<RegistryRedemptionResult>>>

  /**
   * Construct and simulate a redemption_iteration_limit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  redemption_iteration_limit: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a preview_branch_redemption_rate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  preview_branch_redemption_rate: ({token, amount}: {token: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a set_branch_factory transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_branch_factory: ({admin, branch_factory}: {admin: string, branch_factory: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a set_pause_guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_pause_guardian: ({admin, new_guardian}: {admin: string, new_guardian: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a accept_lucent_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  accept_lucent_admin: ({pending_admin}: {pending_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a propose_lucent_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  propose_lucent_admin: ({admin, new_admin}: {admin: string, new_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a star_usd transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  star_usd: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a get_token transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_token: ({index}: {index: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a get_branch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_branch: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Branch>>>

  /**
   * Construct and simulate a get_tokens transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_tokens: (options?: MethodOptions) => Promise<AssembledTransaction<Array<string>>>

  /**
   * Construct and simulate a lucent_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  lucent_admin: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a get_trove_nft transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_trove_nft: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a branch_factory transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  branch_factory: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a is_active_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_active_pool: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a pause_guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pause_guardian: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a pending_branch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_branch: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<PendingBranch>>>

  /**
   * Construct and simulate a get_token_index transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_token_index: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a max_collaterals transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  max_collaterals: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a storage_version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  storage_version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a is_branch_active transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_branch_active: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<boolean>>>

  /**
   * Construct and simulate a is_trove_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_trove_manager: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a get_trove_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_trove_manager: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a is_branch_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_branch_manager: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a is_stability_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_stability_pool: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a total_collaterals transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  total_collaterals: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a get_branch_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_branch_manager: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a initial_collaterals transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Constructor-committed collateral exemptions that have not yet been
   * consumed. Once a listed branch activates it disappears permanently.
   */
  initial_collaterals: (options?: MethodOptions) => Promise<AssembledTransaction<Array<string>>>

  /**
   * Construct and simulate a pending_branch_count transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_branch_count: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a pending_lucent_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_lucent_admin: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a is_initial_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_initial_collateral: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a get_trove_nft_by_index transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_trove_nft_by_index: ({index}: {index: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a is_borrower_operations transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_borrower_operations: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a branch_activation_timelock transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  branch_activation_timelock: (options?: MethodOptions) => Promise<AssembledTransaction<u64>>

  /**
   * Construct and simulate a get_trove_manager_by_index transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_trove_manager_by_index: ({index}: {index: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a is_registered_borrower_ops transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_registered_borrower_ops: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a get_branch_manager_by_index transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_branch_manager_by_index: ({index}: {index: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a is_registered_trove_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_registered_trove_manager: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a is_registered_branch_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_registered_branch_manager: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a is_registered_stability_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  is_registered_stability_pool: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a execute_new_branch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  execute_new_branch: ({branch_factory, token}: {branch_factory: string, token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a propose_new_branch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Proposes one exact branch record for delayed activation.
   */
  propose_new_branch: ({branch_factory, branch}: {branch_factory: string, branch: Branch}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_branch_proposal transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_branch_proposal: ({admin, token}: {admin: string, token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a extend_ttl transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  extend_ttl: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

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

  /**
   * Construct and simulate a pause_branch_minting transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pause_branch_minting: ({authority, token}: {authority: string, token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a unpause_branch_minting transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  unpause_branch_minting: ({authority, token}: {authority: string, token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a pause_all_branches_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pauses a bounded slice of registered branches. Callers repeat with the
   * returned `next_index` until `end_reached` is true. Reaching the end does
   * not prove earlier slices were called, so operators must start at zero
   * and verify every branch afterward.
   */
  pause_all_branches_batch: ({authority, start_index, max_branches}: {authority: string, start_index: u32, max_branches: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<AllBranchesBatchResult>>>

  /**
   * Construct and simulate a unpause_all_branches_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Unpauses a bounded slice of registered branches. This is the
   * Soroban-resource-bounded equivalent of Ebisu's `unpauseAllBranches` and
   * is restricted to the current Lucent admin.
   */
  unpause_all_branches_batch: ({authority, start_index, max_branches}: {authority: string, start_index: u32, max_branches: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<AllBranchesBatchResult>>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {star_usd, lucent_admin, initial_collaterals}: {star_usd: string, lucent_admin: string, initial_collaterals: Array<string>},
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
    return ContractClient.deploy({star_usd, lucent_admin, initial_collaterals}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAAAAAAAAAAAJYmFzZV9yYXRlAAAAAAAAAAAAAAEAAAPpAAAACwAAAAM=",
        "AAAAAAAAAAAAAAARZGVjYXllZF9iYXNlX3JhdGUAAAAAAAAAAAAAAQAAA+kAAAALAAAAAw==",
        "AAAAAAAAAAAAAAARcmVkZWVtX2NvbGxhdGVyYWwAAAAAAAAEAAAAAAAAAAhyZWRlZW1lcgAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAALbWF4aW11bV9mZWUAAAAACwAAAAAAAAAObWF4X2l0ZXJhdGlvbnMAAAAAAAQAAAABAAAD6QAAB9AAAAAYUmVnaXN0cnlSZWRlbXB0aW9uUmVzdWx0AAAAAw==",
        "AAAAAAAAAAAAAAAacmVkZW1wdGlvbl9pdGVyYXRpb25fbGltaXQAAAAAAAAAAAABAAAABA==",
        "AAAAAAAAAAAAAAAecHJldmlld19icmFuY2hfcmVkZW1wdGlvbl9yYXRlAAAAAAACAAAAAAAAAAV0b2tlbgAAAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAACwAAAAM=",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAMAAAAAAAAACHN0YXJfdXNkAAAAEwAAAAAAAAAMbHVjZW50X2FkbWluAAAAEwAAAAAAAAATaW5pdGlhbF9jb2xsYXRlcmFscwAAAAPqAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAASc2V0X2JyYW5jaF9mYWN0b3J5AAAAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAADmJyYW5jaF9mYWN0b3J5AAAAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAASc2V0X3BhdXNlX2d1YXJkaWFuAAAAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAADG5ld19ndWFyZGlhbgAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAATYWNjZXB0X2x1Y2VudF9hZG1pbgAAAAABAAAAAAAAAA1wZW5kaW5nX2FkbWluAAAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAUcHJvcG9zZV9sdWNlbnRfYWRtaW4AAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAACW5ld19hZG1pbgAAAAAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAAJQAAAAAAAAASQWxyZWFkeUluaXRpYWxpemVkAAAAAAABAAAAAAAAAA5Ob3RJbml0aWFsaXplZAAAAAAAAgAAAAAAAAAOTm90THVjZW50QWRtaW4AAAAAAAMAAAAAAAAAE0JyYW5jaEZhY3RvcnlOb3RTZXQAAAAABAAAAAAAAAAQTm90QnJhbmNoRmFjdG9yeQAAAAUAAAAAAAAAFU1heENvbGxhdGVyYWxzUmVhY2hlZAAAAAAAAAYAAAAAAAAAFlRva2VuQWxyZWFkeVJlZ2lzdGVyZWQAAAAAAAcAAAAAAAAAElRva2VuTm90UmVnaXN0ZXJlZAAAAAAACAAAAAAAAAAMSW52YWxpZEluZGV4AAAACQAAAAAAAAAQTm9QZW5kaW5nVXBncmFkZQAAAAwAAAAAAAAAFkludmFsaWRVcGdyYWRlV2FzbUhhc2gAAAAAAA0AAAAAAAAAGVVwZ3JhZGVUaW1lbG9ja05vdEVsYXBzZWQAAAAAAAAOAAAAAAAAABdCcmFuY2hGYWN0b3J5QWxyZWFkeVNldAAAAAAPAAAAAAAAABRJbnZhbGlkQnJhbmNoRmFjdG9yeQAAABAAAAAAAAAAFkludmFsaWRDb2xsYXRlcmFsVG9rZW4AAAAAABEAAAAAAAAAFkludmFsaWRCcmFuY2hDb21wb25lbnQAAAAAABIAAAAAAAAAGkludmFsaWRCcmFuY2hDb25maWd1cmF0aW9uAAAAAAATAAAAAAAAABtCcmFuY2hQcm9wb3NhbEFscmVhZHlFeGlzdHMAAAAAFAAAAAAAAAAWQnJhbmNoUHJvcG9zYWxOb3RGb3VuZAAAAAAAFQAAAAAAAAAiQnJhbmNoQWN0aXZhdGlvblRpbWVsb2NrTm90RWxhcHNlZAAAAAAAFgAAAAAAAAAaQ29tcG9uZW50QWxyZWFkeVJlZ2lzdGVyZWQAAAAAABgAAAAAAAAAFE5vUGVuZGluZ0x1Y2VudEFkbWluAAAAGQAAAAAAAAAVTm90UGVuZGluZ0x1Y2VudEFkbWluAAAAAAAAGgAAAAAAAAASSW52YWxpZEx1Y2VudEFkbWluAAAAAAAbAAAAAAAAAA5JbnZhbGlkU3RhclVTRAAAAAAAHAAAAAAAAAASQXJpdGhtZXRpY092ZXJmbG93AAAAAAAdAAAAAAAAABRJbnZhbGlkUmVnaXN0cnlTdGF0ZQAAAB4AAAAAAAAAF0ludmFsaWRSZWRlbXB0aW9uQW1vdW50AAAAAB8AAAAAAAAAEUludmFsaWRNYXhpbXVtRmVlAAAAAAAAIAAAAAAAAAAQTm9SZWRlZW1hYmxlRGVidAAAACEAAAAAAAAAGEludmFsaWRTdGFyVVNEQ29udHJvbGxlcgAAACIAAAAAAAAAG1JlZGVtcHRpb25JdGVyYXRpb25zVG9vSGlnaAAAAAAjAAAAAAAAABpEdXBsaWNhdGVJbml0aWFsQ29sbGF0ZXJhbAAAAAAAJAAAAAAAAAAUSW52YWxpZFBhdXNlR3VhcmRpYW4AAAAlAAAAAAAAABBOb3RQYXVzZUd1YXJkaWFuAAAAJgAAAAAAAAASSW52YWxpZEJyYW5jaEJhdGNoAAAAAAAnAAAAAAAAABROb0JyYW5jaGVzUmVnaXN0ZXJlZAAAACg=",
        "AAAAAQAAADRCcmFuY2ggYXdhaXRpbmcgdGhlIHJlZ2lzdHJ5LWxldmVsIGFjdGl2YXRpb24gZGVsYXkuAAAAAAAAAA1QZW5kaW5nQnJhbmNoAAAAAAAAAwAAAAAAAAAGYnJhbmNoAAAAAAfQAAAABkJyYW5jaAAAAAAAAAAAAA1leGVjdXRhYmxlX2F0AAAAAAAABgAAAAAAAAALcHJvcG9zZWRfYXQAAAAABg==",
        "AAAAAQAAAEJDdXJzb3IgcmV0dXJuZWQgYnkgYSBib3VuZGVkIGFsbC1icmFuY2ggbWludGluZy1wb2xpY3kgaW52b2NhdGlvbi4AAAAAAAAAAAAWQWxsQnJhbmNoZXNCYXRjaFJlc3VsdAAAAAAAAwAAAAAAAAASYnJhbmNoZXNfcHJvY2Vzc2VkAAAAAAAEAAAAy1RydWUgd2hlbiB0aGlzIHNsaWNlIHJlYWNoZWQgdGhlIGN1cnJlbnQgZW5kIG9mIHRoZSB0b2tlbiBsaXN0LiBJdCBkb2VzCm5vdCBwcm92ZSB0aGF0IGEgY2FsbGVyIHN0YXJ0ZWQgYXQgemVybyBvciB0aGF0IGVhcmxpZXIgYnJhbmNoZXMgcmVtYWluCmluIHRoZSByZXF1ZXN0ZWQgc3RhdGU7IG9wZXJhdG9ycyBtdXN0IHZlcmlmeSBldmVyeSBicmFuY2guAAAAAAtlbmRfcmVhY2hlZAAAAAABAAAAAAAAAApuZXh0X2luZGV4AAAAAAAE",
        "AAAAAQAAAAAAAAAAAAAAGFJlZ2lzdHJ5UmVkZW1wdGlvblJlc3VsdAAAAAYAAAAAAAAADmFsbG9jYXRlZF9kZWJ0AAAAAAALAAAAhk51bWJlciBvZiBicmFuY2hlcyB0aGF0IGNhbmNlbGVkIGEgbm9uLXplcm8gYW1vdW50IG9mIGRlYnQuIEJyYW5jaGVzCmluc3BlY3RlZCB3aXRob3V0IGZpbGxpbmcgYW55IGRlYnQgYXJlIGludGVudGlvbmFsbHkgbm90IGNvdW50ZWQuAAAAAAANYnJhbmNoZXNfdXNlZAAAAAAAAAQAAAAAAAAADmNvbGxhdGVyYWxfZmVlAAAAAAALAAAAAAAAAA9jb2xsYXRlcmFsX3NlbnQAAAAACwAAAAAAAAANcmVkZWVtZWRfZGVidAAAAAAAAAsAAAAAAAAADnJlcXVlc3RlZF9kZWJ0AAAAAAAL",
        "AAAABQAAAAAAAAAAAAAADkJyYW5jaFByb3Bvc2VkAAAAAAACAAAABmJyYW5jaAAAAAAACHByb3Bvc2VkAAAABAAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAAAAAAAAGYnJhbmNoAAAAAAfQAAAABkJyYW5jaAAAAAAAAAAAAAAAAAALcHJvcG9zZWRfYXQAAAAABgAAAAAAAAAAAAAADWV4ZWN1dGFibGVfYXQAAAAAAAAGAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAD0Jhc2VSYXRlVXBkYXRlZAAAAAACAAAACnJlZGVtcHRpb24AAAAAAAliYXNlX3JhdGUAAAAAAAACAAAAAAAAAAliYXNlX3JhdGUAAAAAAAALAAAAAAAAAAAAAAASZmVlX29wZXJhdGlvbl90aW1lAAAAAAAGAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAD0JyYW5jaEFjdGl2YXRlZAAAAAACAAAABmJyYW5jaAAAAAAACWFjdGl2YXRlZAAAAAAAAAMAAAAAAAAABXRva2VuAAAAAAAAEwAAAAEAAAAAAAAABWluZGV4AAAAAAAABAAAAAAAAAAAAAAABmJyYW5jaAAAAAAH0AAAAAZCcmFuY2gAAAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAEEJyYW5jaEZhY3RvcnlTZXQAAAACAAAAB2ZhY3RvcnkAAAAAA3NldAAAAAABAAAAAAAAAA5icmFuY2hfZmFjdG9yeQAAAAAAEwAAAAEAAAAC",
        "AAAABQAAAAAAAAAAAAAAE0JyYW5jaE1pbnRpbmdQYXVzZWQAAAAAAgAAAAdtaW50aW5nAAAAAA1icmFuY2hfcGF1c2VkAAAAAAAAAgAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAABMAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAE0x1Y2VudEFkbWluUHJvcG9zZWQAAAAAAgAAAAVhZG1pbgAAAAAAAAhwcm9wb3NlZAAAAAIAAAAAAAAADWN1cnJlbnRfYWRtaW4AAAAAAAATAAAAAQAAAAAAAAANcGVuZGluZ19hZG1pbgAAAAAAABMAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAE1JlZGVtcHRpb25Qcm9jZXNzZWQAAAAAAgAAAApyZWRlbXB0aW9uAAAAAAAIcmVnaXN0cnkAAAACAAAAAAAAAAhyZWRlZW1lcgAAABMAAAABAAAAAAAAAAZyZXN1bHQAAAAAB9AAAAAYUmVnaXN0cnlSZWRlbXB0aW9uUmVzdWx0AAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAE1JlZ2lzdHJ5SW5pdGlhbGl6ZWQAAAAAAgAAAAhyZWdpc3RyeQAAAAtpbml0aWFsaXplZAAAAAADAAAAAAAAAAhzdGFyX3VzZAAAABMAAAABAAAAAAAAAAxsdWNlbnRfYWRtaW4AAAATAAAAAAAAAAAAAAATaW5pdGlhbF9jb2xsYXRlcmFscwAAAAPqAAAAEwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFFBhdXNlR3VhcmRpYW5DaGFuZ2VkAAAAAgAAAAdtaW50aW5nAAAAABBndWFyZGlhbl9jaGFuZ2VkAAAAAgAAAAAAAAAMb2xkX2d1YXJkaWFuAAAAEwAAAAEAAAAAAAAADG5ld19ndWFyZGlhbgAAABMAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAFUFsbEJyYW5jaGVzUGF1c2VCYXRjaAAAAAAAAAIAAAAHbWludGluZwAAAAAPcGF1c2VfYWxsX2JhdGNoAAAAAAQAAAAAAAAAC3N0YXJ0X2luZGV4AAAAAAQAAAAAAAAAAAAAABJicmFuY2hlc19wcm9jZXNzZWQAAAAAAAQAAAAAAAAAAAAAAApuZXh0X2luZGV4AAAAAAAEAAAAAAAAAAAAAAALZW5kX3JlYWNoZWQAAAAAAQAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFUJyYW5jaE1pbnRpbmdVbnBhdXNlZAAAAAAAAAIAAAAHbWludGluZwAAAAAPYnJhbmNoX3VucGF1c2VkAAAAAAIAAAAAAAAABXRva2VuAAAAAAAAEwAAAAEAAAAAAAAADmJyYW5jaF9tYW5hZ2VyAAAAAAATAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAFkJyYW5jaFByb3Bvc2FsQ2FuY2VsZWQAAAAAAAIAAAAGYnJhbmNoAAAAAAAIY2FuY2VsZWQAAAABAAAAAAAAAAV0b2tlbgAAAAAAABMAAAABAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAFkx1Y2VudEFkbWluVHJhbnNmZXJyZWQAAAAAAAIAAAAFYWRtaW4AAAAAAAALdHJhbnNmZXJyZWQAAAAAAgAAAAAAAAAJbmV3X2FkbWluAAAAAAAAEwAAAAEAAAAAAAAACW9sZF9hZG1pbgAAAAAAABMAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAF0FsbEJyYW5jaGVzVW5wYXVzZUJhdGNoAAAAAAIAAAAHbWludGluZwAAAAARdW5wYXVzZV9hbGxfYmF0Y2gAAAAAAAAEAAAAAAAAAAtzdGFydF9pbmRleAAAAAAEAAAAAAAAAAAAAAASYnJhbmNoZXNfcHJvY2Vzc2VkAAAAAAAEAAAAAAAAAAAAAAAKbmV4dF9pbmRleAAAAAAABAAAAAAAAAAAAAAAC2VuZF9yZWFjaGVkAAAAAAEAAAAAAAAAAg==",
        "AAAAAAAAAAAAAAAHdmVyc2lvbgAAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAAAAAAAIc3Rhcl91c2QAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAJZ2V0X3Rva2VuAAAAAAAAAQAAAAAAAAAFaW5kZXgAAAAAAAAEAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAKZ2V0X2JyYW5jaAAAAAAAAQAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAA+kAAAfQAAAABkJyYW5jaAAAAAAAAw==",
        "AAAAAAAAAAAAAAAKZ2V0X3Rva2VucwAAAAAAAAAAAAEAAAPqAAAAEw==",
        "AAAAAAAAAAAAAAAMbHVjZW50X2FkbWluAAAAAAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAANZ2V0X3Ryb3ZlX25mdAAAAAAAAAEAAAAAAAAABXRva2VuAAAAAAAAEwAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAAOYnJhbmNoX2ZhY3RvcnkAAAAAAAAAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAAOaXNfYWN0aXZlX3Bvb2wAAAAAAAEAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAEAAAAB",
        "AAAAAAAAAAAAAAAOcGF1c2VfZ3VhcmRpYW4AAAAAAAAAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAAOcGVuZGluZ19icmFuY2gAAAAAAAEAAAAAAAAABXRva2VuAAAAAAAAEwAAAAEAAAPpAAAH0AAAAA1QZW5kaW5nQnJhbmNoAAAAAAAAAw==",
        "AAAAAAAAAAAAAAAPZ2V0X3Rva2VuX2luZGV4AAAAAAEAAAAAAAAABXRva2VuAAAAAAAAEwAAAAEAAAPpAAAABAAAAAM=",
        "AAAAAAAAAAAAAAAPbWF4X2NvbGxhdGVyYWxzAAAAAAAAAAABAAAABA==",
        "AAAAAAAAAAAAAAAPc3RvcmFnZV92ZXJzaW9uAAAAAAAAAAABAAAABA==",
        "AAAAAAAAAAAAAAAQaXNfYnJhbmNoX2FjdGl2ZQAAAAEAAAAAAAAABXRva2VuAAAAAAAAEwAAAAEAAAPpAAAAAQAAAAM=",
        "AAAAAAAAAAAAAAAQaXNfdHJvdmVfbWFuYWdlcgAAAAEAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAEAAAAB",
        "AAAAAAAAAAAAAAARZ2V0X3Ryb3ZlX21hbmFnZXIAAAAAAAABAAAAAAAAAAV0b2tlbgAAAAAAABMAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAARaXNfYnJhbmNoX21hbmFnZXIAAAAAAAABAAAAAAAAAAhvcGVyYXRvcgAAABMAAAABAAAAAQ==",
        "AAAAAAAAAAAAAAARaXNfc3RhYmlsaXR5X3Bvb2wAAAAAAAABAAAAAAAAAAhvcGVyYXRvcgAAABMAAAABAAAAAQ==",
        "AAAAAAAAAAAAAAARdG90YWxfY29sbGF0ZXJhbHMAAAAAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAAAAAAASZ2V0X2JyYW5jaF9tYW5hZ2VyAAAAAAABAAAAAAAAAAV0b2tlbgAAAAAAABMAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAIZDb25zdHJ1Y3Rvci1jb21taXR0ZWQgY29sbGF0ZXJhbCBleGVtcHRpb25zIHRoYXQgaGF2ZSBub3QgeWV0IGJlZW4KY29uc3VtZWQuIE9uY2UgYSBsaXN0ZWQgYnJhbmNoIGFjdGl2YXRlcyBpdCBkaXNhcHBlYXJzIHBlcm1hbmVudGx5LgAAAAAAE2luaXRpYWxfY29sbGF0ZXJhbHMAAAAAAAAAAAEAAAPqAAAAEw==",
        "AAAAAAAAAAAAAAAUcGVuZGluZ19icmFuY2hfY291bnQAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAAAAAAAUcGVuZGluZ19sdWNlbnRfYWRtaW4AAAAAAAAAAQAAA+gAAAAT",
        "AAAAAAAAAAAAAAAVaXNfaW5pdGlhbF9jb2xsYXRlcmFsAAAAAAAAAQAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAAAE=",
        "AAAAAAAAAAAAAAAWZ2V0X3Ryb3ZlX25mdF9ieV9pbmRleAAAAAAAAQAAAAAAAAAFaW5kZXgAAAAAAAAEAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAWaXNfYm9ycm93ZXJfb3BlcmF0aW9ucwAAAAAAAQAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAAAE=",
        "AAAAAAAAAAAAAAAaYnJhbmNoX2FjdGl2YXRpb25fdGltZWxvY2sAAAAAAAAAAAABAAAABg==",
        "AAAAAAAAAAAAAAAaZ2V0X3Ryb3ZlX21hbmFnZXJfYnlfaW5kZXgAAAAAAAEAAAAAAAAABWluZGV4AAAAAAAABAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAAaaXNfcmVnaXN0ZXJlZF9ib3Jyb3dlcl9vcHMAAAAAAAEAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAEAAAAB",
        "AAAAAAAAAAAAAAAbZ2V0X2JyYW5jaF9tYW5hZ2VyX2J5X2luZGV4AAAAAAEAAAAAAAAABWluZGV4AAAAAAAABAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAAbaXNfcmVnaXN0ZXJlZF90cm92ZV9tYW5hZ2VyAAAAAAEAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAEAAAAB",
        "AAAAAAAAAAAAAAAcaXNfcmVnaXN0ZXJlZF9icmFuY2hfbWFuYWdlcgAAAAEAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAEAAAAB",
        "AAAAAAAAAAAAAAAcaXNfcmVnaXN0ZXJlZF9zdGFiaWxpdHlfcG9vbAAAAAEAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAEAAAAB",
        "AAAAAAAAAAAAAAASZXhlY3V0ZV9uZXdfYnJhbmNoAAAAAAACAAAAAAAAAA5icmFuY2hfZmFjdG9yeQAAAAAAEwAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAADhQcm9wb3NlcyBvbmUgZXhhY3QgYnJhbmNoIHJlY29yZCBmb3IgZGVsYXllZCBhY3RpdmF0aW9uLgAAABJwcm9wb3NlX25ld19icmFuY2gAAAAAAAIAAAAAAAAADmJyYW5jaF9mYWN0b3J5AAAAAAATAAAAAAAAAAZicmFuY2gAAAAAB9AAAAAGQnJhbmNoAAAAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAAWY2FuY2VsX2JyYW5jaF9wcm9wb3NhbAAAAAAAAgAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAV0b2tlbgAAAAAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAAKZXh0ZW5kX3R0bAAAAAAAAAAAAAA=",
        "AAAAAAAAAAAAAAAOY2FuY2VsX3VwZ3JhZGUAAAAAAAEAAAAAAAAABWFkbWluAAAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAPZXhlY3V0ZV91cGdyYWRlAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAANbmV3X3dhc21faGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAPcGVuZGluZ191cGdyYWRlAAAAAAAAAAABAAAD6AAAB9AAAAAOUGVuZGluZ1VwZ3JhZGUAAA==",
        "AAAAAAAAAAAAAAAPcHJvcG9zZV91cGdyYWRlAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAANbmV3X3dhc21faGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAQdXBncmFkZV90aW1lbG9jawAAAAAAAAABAAAABg==",
        "AAAAAAAAAAAAAAAUcGF1c2VfYnJhbmNoX21pbnRpbmcAAAACAAAAAAAAAAlhdXRob3JpdHkAAAAAAAATAAAAAAAAAAV0b2tlbgAAAAAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAAWdW5wYXVzZV9icmFuY2hfbWludGluZwAAAAAAAgAAAAAAAAAJYXV0aG9yaXR5AAAAAAAAEwAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAPhQYXVzZXMgYSBib3VuZGVkIHNsaWNlIG9mIHJlZ2lzdGVyZWQgYnJhbmNoZXMuIENhbGxlcnMgcmVwZWF0IHdpdGggdGhlCnJldHVybmVkIGBuZXh0X2luZGV4YCB1bnRpbCBgZW5kX3JlYWNoZWRgIGlzIHRydWUuIFJlYWNoaW5nIHRoZSBlbmQgZG9lcwpub3QgcHJvdmUgZWFybGllciBzbGljZXMgd2VyZSBjYWxsZWQsIHNvIG9wZXJhdG9ycyBtdXN0IHN0YXJ0IGF0IHplcm8KYW5kIHZlcmlmeSBldmVyeSBicmFuY2ggYWZ0ZXJ3YXJkLgAAABhwYXVzZV9hbGxfYnJhbmNoZXNfYmF0Y2gAAAADAAAAAAAAAAlhdXRob3JpdHkAAAAAAAATAAAAAAAAAAtzdGFydF9pbmRleAAAAAAEAAAAAAAAAAxtYXhfYnJhbmNoZXMAAAAEAAAAAQAAA+kAAAfQAAAAFkFsbEJyYW5jaGVzQmF0Y2hSZXN1bHQAAAAAAAM=",
        "AAAAAAAAAK9VbnBhdXNlcyBhIGJvdW5kZWQgc2xpY2Ugb2YgcmVnaXN0ZXJlZCBicmFuY2hlcy4gVGhpcyBpcyB0aGUKU29yb2Jhbi1yZXNvdXJjZS1ib3VuZGVkIGVxdWl2YWxlbnQgb2YgRWJpc3UncyBgdW5wYXVzZUFsbEJyYW5jaGVzYCBhbmQKaXMgcmVzdHJpY3RlZCB0byB0aGUgY3VycmVudCBMdWNlbnQgYWRtaW4uAAAAABp1bnBhdXNlX2FsbF9icmFuY2hlc19iYXRjaAAAAAAAAwAAAAAAAAAJYXV0aG9yaXR5AAAAAAAAEwAAAAAAAAALc3RhcnRfaW5kZXgAAAAABAAAAAAAAAAMbWF4X2JyYW5jaGVzAAAABAAAAAEAAAPpAAAH0AAAABZBbGxCcmFuY2hlc0JhdGNoUmVzdWx0AAAAAAAD",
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
    base_rate: this.txFromJSON<Result<i128>>,
        decayed_base_rate: this.txFromJSON<Result<i128>>,
        redeem_collateral: this.txFromJSON<Result<RegistryRedemptionResult>>,
        redemption_iteration_limit: this.txFromJSON<u32>,
        preview_branch_redemption_rate: this.txFromJSON<Result<i128>>,
        set_branch_factory: this.txFromJSON<Result<void>>,
        set_pause_guardian: this.txFromJSON<Result<void>>,
        accept_lucent_admin: this.txFromJSON<Result<void>>,
        propose_lucent_admin: this.txFromJSON<Result<void>>,
        version: this.txFromJSON<u32>,
        star_usd: this.txFromJSON<Result<string>>,
        get_token: this.txFromJSON<Result<string>>,
        get_branch: this.txFromJSON<Result<Branch>>,
        get_tokens: this.txFromJSON<Array<string>>,
        lucent_admin: this.txFromJSON<Result<string>>,
        get_trove_nft: this.txFromJSON<Result<string>>,
        branch_factory: this.txFromJSON<Result<string>>,
        is_active_pool: this.txFromJSON<boolean>,
        pause_guardian: this.txFromJSON<Result<string>>,
        pending_branch: this.txFromJSON<Result<PendingBranch>>,
        get_token_index: this.txFromJSON<Result<u32>>,
        max_collaterals: this.txFromJSON<u32>,
        storage_version: this.txFromJSON<u32>,
        is_branch_active: this.txFromJSON<Result<boolean>>,
        is_trove_manager: this.txFromJSON<boolean>,
        get_trove_manager: this.txFromJSON<Result<string>>,
        is_branch_manager: this.txFromJSON<boolean>,
        is_stability_pool: this.txFromJSON<boolean>,
        total_collaterals: this.txFromJSON<u32>,
        get_branch_manager: this.txFromJSON<Result<string>>,
        initial_collaterals: this.txFromJSON<Array<string>>,
        pending_branch_count: this.txFromJSON<u32>,
        pending_lucent_admin: this.txFromJSON<Option<string>>,
        is_initial_collateral: this.txFromJSON<boolean>,
        get_trove_nft_by_index: this.txFromJSON<Result<string>>,
        is_borrower_operations: this.txFromJSON<boolean>,
        branch_activation_timelock: this.txFromJSON<u64>,
        get_trove_manager_by_index: this.txFromJSON<Result<string>>,
        is_registered_borrower_ops: this.txFromJSON<boolean>,
        get_branch_manager_by_index: this.txFromJSON<Result<string>>,
        is_registered_trove_manager: this.txFromJSON<boolean>,
        is_registered_branch_manager: this.txFromJSON<boolean>,
        is_registered_stability_pool: this.txFromJSON<boolean>,
        execute_new_branch: this.txFromJSON<Result<void>>,
        propose_new_branch: this.txFromJSON<Result<void>>,
        cancel_branch_proposal: this.txFromJSON<Result<void>>,
        extend_ttl: this.txFromJSON<null>,
        cancel_upgrade: this.txFromJSON<Result<void>>,
        execute_upgrade: this.txFromJSON<Result<void>>,
        pending_upgrade: this.txFromJSON<Option<PendingUpgrade>>,
        propose_upgrade: this.txFromJSON<Result<void>>,
        upgrade_timelock: this.txFromJSON<u64>,
        pause_branch_minting: this.txFromJSON<Result<void>>,
        unpause_branch_minting: this.txFromJSON<Result<void>>,
        pause_all_branches_batch: this.txFromJSON<Result<AllBranchesBatchResult>>,
        unpause_all_branches_batch: this.txFromJSON<Result<AllBranchesBatchResult>>
  }
}
