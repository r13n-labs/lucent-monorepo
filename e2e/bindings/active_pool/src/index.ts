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
  3: {message:"InvalidAdmin"},
  4: {message:"InvalidCollateralSac"},
  5: {message:"NotAdmin"},
  6: {message:"RolesAlreadyBound"},
  7: {message:"RolesNotBound"},
  8: {message:"InvalidRole"},
  9: {message:"InvalidRoleConfiguration"},
  10: {message:"UnauthorizedOperator"},
  11: {message:"InvalidAmount"},
  12: {message:"InvalidTransferParty"},
  13: {message:"ArithmeticOverflow"},
  14: {message:"InsufficientAccountedCollateral"},
  15: {message:"InsufficientActualCollateral"},
  16: {message:"InsufficientDebt"},
  17: {message:"BalanceInvariantViolation"},
  18: {message:"TokenBalanceMismatch"},
  19: {message:"NoPendingUpgrade"},
  20: {message:"InvalidUpgradeWasmHash"},
  21: {message:"UpgradeTimelockNotElapsed"},
  22: {message:"UpgradeArithmeticOverflow"},
  23: {message:"InvalidTroveChange"},
  24: {message:"InvalidAggregateState"},
  25: {message:"InvalidRiskParameters"},
  26: {message:"MissingBatchManager"},
  27: {message:"ShutdownAlreadySet"},
  28: {message:"ProtocolShutdown"}
}


/**
 * Contracts permitted to move ActivePool state for one collateral branch.
 * 
 * These addresses are bound once after all branch contracts have been
 * deployed. They are immutable in storage version 1.
 */
export interface PoolRoles {
  borrower_operations: string;
  branch_manager: string;
  default_pool: string;
  /**
 * Passive recipient of the non-Stability-Pool interest share. It may be
 * a ledger treasury account or a downstream Wasm distribution contract.
 */
interest_router: string;
  stability_pool: string;
  star_usd_controller: string;
  trove_manager: string;
}


/**
 * Reconciliation view between protocol accounting and the SAC ledger.
 */
export interface CollateralBalance {
  accounted: i128;
  actual: i128;
  /**
 * Unsolicited SAC transfers are reported as surplus and are never silently
 * incorporated into borrower collateral accounting.
 */
surplus: i128;
}


export interface AggregateDebtState {
  batch_management_fees: i128;
  last_batch_fee_update_at: u64;
  last_update_at: u64;
  recorded_debt: i128;
  shutdown_at: u64;
  total_debt_taken: i128;
  weighted_batch_fee_sum: i128;
  weighted_debt_sum: i128;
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
   * Construct and simulate a deposit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pulls collateral into custody and updates accounting atomically.
   * 
   * `operator` must be BorrowerOperations or DefaultPool, and `from` must
   * authorize the exact invocation. This intentionally combines Ebisu's
   * transfer and accounting steps so accounting cannot be increased without
   * a real SAC balance increase.
   */
  deposit: ({operator, from, amount}: {operator: string, from: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a withdraw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Sends collateral from custody while preserving both recorded and raw
   * SAC balance invariants.
   */
  withdraw: ({operator, to, amount}: {operator: string, to: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a account_received transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Accounts collateral already transferred by the configured DefaultPool.
   * A raw-balance solvency check prevents unfunded accounting.
   */
  account_received: ({operator, amount}: {operator: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a send_to_default_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Moves active collateral to the configured DefaultPool and accounts the
   * receiving pool in the same atomic invocation.
   */
  send_to_default_pool: ({operator, amount}: {operator: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a extend_ttl transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless maintenance. This extends only this contract's instance
   * entry; the XLM SAC maintains its own ledger entries.
   */
  extend_ttl: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a bind_roles transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Binds the branch contracts exactly once after they all exist on-chain.
   * No economic entrypoint is usable before this succeeds.
   */
  bind_roles: ({admin, roles, stability_pool_yield_split}: {admin: string, roles: PoolRoles, stability_pool_yield_split: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a set_stability_pool_yield_split transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Atomically mirrors the BranchManager's timelocked yield split without
   * making ActivePool call back into a BranchManager already on the stack.
   */
  set_stability_pool_yield_split: ({operator, value}: {operator: string, value: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a debt transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  debt: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a roles transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  roles: (options?: MethodOptions) => Promise<AssembledTransaction<Result<PoolRoles>>>

  /**
   * Construct and simulate a version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a pool_totals transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pool_totals: (options?: MethodOptions) => Promise<AssembledTransaction<Result<PoolTotals>>>

  /**
   * Construct and simulate a roles_bound transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  roles_bound: (options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a shutdown_at transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  shutdown_at: (options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a default_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  default_pool: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a trove_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  trove_manager: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a branch_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  branch_manager: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a collateral_sac transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  collateral_sac: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a storage_version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  storage_version: (options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a total_debt_taken transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  total_debt_taken: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a collateral_balance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  collateral_balance: (options?: MethodOptions) => Promise<AssembledTransaction<Result<CollateralBalance>>>

  /**
   * Construct and simulate a borrower_operations transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  borrower_operations: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a star_usd_controller transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  star_usd_controller: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a accounted_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  accounted_collateral: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a aggregate_debt_state transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  aggregate_debt_state: (options?: MethodOptions) => Promise<AssembledTransaction<Result<AggregateDebtState>>>

  /**
   * Construct and simulate a approximate_average_rate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Approximate post-change average rate used to quote an upfront fee.
   * The caller must pass a zero upfront fee to avoid circular accounting.
   */
  approximate_average_rate: ({change}: {change: TroveChange}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a stability_pool_yield_split transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  stability_pool_yield_split: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a pending_interest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_interest: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a mint_agg_interest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Ebisu-compatible aggregate-interest checkpoint. The Stability Pool
   * share is delivered through the normal ActivePool -> StabilityPool
   * callback used by protocol operations outside StabilityPool.
   */
  mint_agg_interest: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a pending_batch_fee transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_batch_fee: (options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a mint_pending_interest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Deprecated rolling-upgrade alias for the pre-v5 selector.
   * 
   * Keep this for one release so an older BranchManager can still settle
   * interest after ActivePool is upgraded. New integrations must use
   * `mint_agg_interest`.
   */
  mint_pending_interest: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a account_for_batch_change transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Settles a complete batch transition in one ActivePool invocation.
   * 
   * Moving between a batch and individual accounting previously called
   * this contract twice, which made a one-trove exit exceed Stellar's
   * testnet CPU budget. The bounded payout list preserves exact manager
   * fees while aggregate debt and interest are settled only once.
   */
  account_for_batch_change: ({operator, change, fee_payouts}: {operator: string, change: TroveChange, fee_payouts: Array<BatchFeePayout>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a account_for_trove_change transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  account_for_trove_change: ({operator, change, batch_manager}: {operator: string, change: TroveChange, batch_manager: Option<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a mint_agg_interest_for_sp transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Soroban-specific no-callback checkpoint for StabilityPool entry and
   * exit. Calling the normal path from StabilityPool would attempt
   * StabilityPool -> ActivePool -> StabilityPool contract re-entry.
   * 
   * The exact Stability Pool share is minted before it is returned. The
   * caller must allocate the returned amount against its pre-mutation
   * deposit snapshots in the same atomic invocation.
   */
  mint_agg_interest_for_sp: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a set_shutdown transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Irreversibly freezes interest accrual at the current ledger timestamp.
   * BranchManager is responsible for checking the shutdown collateral ratio.
   */
  set_shutdown: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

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
        {admin, collateral_sac}: {admin: string, collateral_sac: string},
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
    return ContractClient.deploy({admin, collateral_sac}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAAAAATBQdWxscyBjb2xsYXRlcmFsIGludG8gY3VzdG9keSBhbmQgdXBkYXRlcyBhY2NvdW50aW5nIGF0b21pY2FsbHkuCgpgb3BlcmF0b3JgIG11c3QgYmUgQm9ycm93ZXJPcGVyYXRpb25zIG9yIERlZmF1bHRQb29sLCBhbmQgYGZyb21gIG11c3QKYXV0aG9yaXplIHRoZSBleGFjdCBpbnZvY2F0aW9uLiBUaGlzIGludGVudGlvbmFsbHkgY29tYmluZXMgRWJpc3Uncwp0cmFuc2ZlciBhbmQgYWNjb3VudGluZyBzdGVwcyBzbyBhY2NvdW50aW5nIGNhbm5vdCBiZSBpbmNyZWFzZWQgd2l0aG91dAphIHJlYWwgU0FDIGJhbGFuY2UgaW5jcmVhc2UuAAAAB2RlcG9zaXQAAAAAAwAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAAAAAARmcm9tAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAFxTZW5kcyBjb2xsYXRlcmFsIGZyb20gY3VzdG9keSB3aGlsZSBwcmVzZXJ2aW5nIGJvdGggcmVjb3JkZWQgYW5kIHJhdwpTQUMgYmFsYW5jZSBpbnZhcmlhbnRzLgAAAAh3aXRoZHJhdwAAAAMAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAACdG8AAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAIFBY2NvdW50cyBjb2xsYXRlcmFsIGFscmVhZHkgdHJhbnNmZXJyZWQgYnkgdGhlIGNvbmZpZ3VyZWQgRGVmYXVsdFBvb2wuCkEgcmF3LWJhbGFuY2Ugc29sdmVuY3kgY2hlY2sgcHJldmVudHMgdW5mdW5kZWQgYWNjb3VudGluZy4AAAAAAAAQYWNjb3VudF9yZWNlaXZlZAAAAAIAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAHRNb3ZlcyBhY3RpdmUgY29sbGF0ZXJhbCB0byB0aGUgY29uZmlndXJlZCBEZWZhdWx0UG9vbCBhbmQgYWNjb3VudHMgdGhlCnJlY2VpdmluZyBwb29sIGluIHRoZSBzYW1lIGF0b21pYyBpbnZvY2F0aW9uLgAAABRzZW5kX3RvX2RlZmF1bHRfcG9vbAAAAAIAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAOY29sbGF0ZXJhbF9zYWMAAAAAABMAAAAA",
        "AAAAAAAAAHtQZXJtaXNzaW9ubGVzcyBtYWludGVuYW5jZS4gVGhpcyBleHRlbmRzIG9ubHkgdGhpcyBjb250cmFjdCdzIGluc3RhbmNlCmVudHJ5OyB0aGUgWExNIFNBQyBtYWludGFpbnMgaXRzIG93biBsZWRnZXIgZW50cmllcy4AAAAACmV4dGVuZF90dGwAAAAAAAAAAAAA",
        "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAAHAAAAAAAAAASQWxyZWFkeUluaXRpYWxpemVkAAAAAAABAAAAAAAAAA5Ob3RJbml0aWFsaXplZAAAAAAAAgAAAAAAAAAMSW52YWxpZEFkbWluAAAAAwAAAAAAAAAUSW52YWxpZENvbGxhdGVyYWxTYWMAAAAEAAAAAAAAAAhOb3RBZG1pbgAAAAUAAAAAAAAAEVJvbGVzQWxyZWFkeUJvdW5kAAAAAAAABgAAAAAAAAANUm9sZXNOb3RCb3VuZAAAAAAAAAcAAAAAAAAAC0ludmFsaWRSb2xlAAAAAAgAAAAAAAAAGEludmFsaWRSb2xlQ29uZmlndXJhdGlvbgAAAAkAAAAAAAAAFFVuYXV0aG9yaXplZE9wZXJhdG9yAAAACgAAAAAAAAANSW52YWxpZEFtb3VudAAAAAAAAAsAAAAAAAAAFEludmFsaWRUcmFuc2ZlclBhcnR5AAAADAAAAAAAAAASQXJpdGhtZXRpY092ZXJmbG93AAAAAAANAAAAAAAAAB9JbnN1ZmZpY2llbnRBY2NvdW50ZWRDb2xsYXRlcmFsAAAAAA4AAAAAAAAAHEluc3VmZmljaWVudEFjdHVhbENvbGxhdGVyYWwAAAAPAAAAAAAAABBJbnN1ZmZpY2llbnREZWJ0AAAAEAAAAAAAAAAZQmFsYW5jZUludmFyaWFudFZpb2xhdGlvbgAAAAAAABEAAAAAAAAAFFRva2VuQmFsYW5jZU1pc21hdGNoAAAAEgAAAAAAAAAQTm9QZW5kaW5nVXBncmFkZQAAABMAAAAAAAAAFkludmFsaWRVcGdyYWRlV2FzbUhhc2gAAAAAABQAAAAAAAAAGVVwZ3JhZGVUaW1lbG9ja05vdEVsYXBzZWQAAAAAAAAVAAAAAAAAABlVcGdyYWRlQXJpdGhtZXRpY092ZXJmbG93AAAAAAAAFgAAAAAAAAASSW52YWxpZFRyb3ZlQ2hhbmdlAAAAAAAXAAAAAAAAABVJbnZhbGlkQWdncmVnYXRlU3RhdGUAAAAAAAAYAAAAAAAAABVJbnZhbGlkUmlza1BhcmFtZXRlcnMAAAAAAAAZAAAAAAAAABNNaXNzaW5nQmF0Y2hNYW5hZ2VyAAAAABoAAAAAAAAAElNodXRkb3duQWxyZWFkeVNldAAAAAAAGwAAAAAAAAAQUHJvdG9jb2xTaHV0ZG93bgAAABw=",
        "AAAAAQAAAL9Db250cmFjdHMgcGVybWl0dGVkIHRvIG1vdmUgQWN0aXZlUG9vbCBzdGF0ZSBmb3Igb25lIGNvbGxhdGVyYWwgYnJhbmNoLgoKVGhlc2UgYWRkcmVzc2VzIGFyZSBib3VuZCBvbmNlIGFmdGVyIGFsbCBicmFuY2ggY29udHJhY3RzIGhhdmUgYmVlbgpkZXBsb3llZC4gVGhleSBhcmUgaW1tdXRhYmxlIGluIHN0b3JhZ2UgdmVyc2lvbiAxLgAAAAAAAAAACVBvb2xSb2xlcwAAAAAAAAcAAAAAAAAAE2JvcnJvd2VyX29wZXJhdGlvbnMAAAAAEwAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAABMAAAAAAAAADGRlZmF1bHRfcG9vbAAAABMAAACLUGFzc2l2ZSByZWNpcGllbnQgb2YgdGhlIG5vbi1TdGFiaWxpdHktUG9vbCBpbnRlcmVzdCBzaGFyZS4gSXQgbWF5IGJlCmEgbGVkZ2VyIHRyZWFzdXJ5IGFjY291bnQgb3IgYSBkb3duc3RyZWFtIFdhc20gZGlzdHJpYnV0aW9uIGNvbnRyYWN0LgAAAAAPaW50ZXJlc3Rfcm91dGVyAAAAABMAAAAAAAAADnN0YWJpbGl0eV9wb29sAAAAAAATAAAAAAAAABNzdGFyX3VzZF9jb250cm9sbGVyAAAAABMAAAAAAAAADXRyb3ZlX21hbmFnZXIAAAAAAAAT",
        "AAAAAQAAAENSZWNvbmNpbGlhdGlvbiB2aWV3IGJldHdlZW4gcHJvdG9jb2wgYWNjb3VudGluZyBhbmQgdGhlIFNBQyBsZWRnZXIuAAAAAAAAAAARQ29sbGF0ZXJhbEJhbGFuY2UAAAAAAAADAAAAAAAAAAlhY2NvdW50ZWQAAAAAAAALAAAAAAAAAAZhY3R1YWwAAAAAAAsAAAB6VW5zb2xpY2l0ZWQgU0FDIHRyYW5zZmVycyBhcmUgcmVwb3J0ZWQgYXMgc3VycGx1cyBhbmQgYXJlIG5ldmVyIHNpbGVudGx5CmluY29ycG9yYXRlZCBpbnRvIGJvcnJvd2VyIGNvbGxhdGVyYWwgYWNjb3VudGluZy4AAAAAAAdzdXJwbHVzAAAAAAs=",
        "AAAAAQAAAAAAAAAAAAAAEkFnZ3JlZ2F0ZURlYnRTdGF0ZQAAAAAACAAAAAAAAAAVYmF0Y2hfbWFuYWdlbWVudF9mZWVzAAAAAAAACwAAAAAAAAAYbGFzdF9iYXRjaF9mZWVfdXBkYXRlX2F0AAAABgAAAAAAAAAObGFzdF91cGRhdGVfYXQAAAAAAAYAAAAAAAAADXJlY29yZGVkX2RlYnQAAAAAAAALAAAAAAAAAAtzaHV0ZG93bl9hdAAAAAAGAAAAAAAAABB0b3RhbF9kZWJ0X3Rha2VuAAAACwAAAAAAAAAWd2VpZ2h0ZWRfYmF0Y2hfZmVlX3N1bQAAAAAACwAAAAAAAAARd2VpZ2h0ZWRfZGVidF9zdW0AAAAAAAAL",
        "AAAAAAAAAH1CaW5kcyB0aGUgYnJhbmNoIGNvbnRyYWN0cyBleGFjdGx5IG9uY2UgYWZ0ZXIgdGhleSBhbGwgZXhpc3Qgb24tY2hhaW4uCk5vIGVjb25vbWljIGVudHJ5cG9pbnQgaXMgdXNhYmxlIGJlZm9yZSB0aGlzIHN1Y2NlZWRzLgAAAAAAAApiaW5kX3JvbGVzAAAAAAADAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAABXJvbGVzAAAAAAAH0AAAAAlQb29sUm9sZXMAAAAAAAAAAAAAGnN0YWJpbGl0eV9wb29sX3lpZWxkX3NwbGl0AAAAAAALAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAIxBdG9taWNhbGx5IG1pcnJvcnMgdGhlIEJyYW5jaE1hbmFnZXIncyB0aW1lbG9ja2VkIHlpZWxkIHNwbGl0IHdpdGhvdXQKbWFraW5nIEFjdGl2ZVBvb2wgY2FsbCBiYWNrIGludG8gYSBCcmFuY2hNYW5hZ2VyIGFscmVhZHkgb24gdGhlIHN0YWNrLgAAAB5zZXRfc3RhYmlsaXR5X3Bvb2xfeWllbGRfc3BsaXQAAAAAAAIAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAFdmFsdWUAAAAAAAALAAAAAQAAA+kAAAACAAAAAw==",
        "AAAABQAAAAAAAAAAAAAAC1NodXRkb3duU2V0AAAAAAIAAAALYWN0aXZlX3Bvb2wAAAAACHNodXRkb3duAAAAAQAAAAAAAAALc2h1dGRvd25fYXQAAAAABgAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADURlYnREZWNyZWFzZWQAAAAAAAACAAAABGRlYnQAAAAJZGVjcmVhc2VkAAAAAAAAAwAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAEZGVidAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAADURlYnRJbmNyZWFzZWQAAAAAAAACAAAABGRlYnQAAAAJaW5jcmVhc2VkAAAAAAAAAwAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAEZGVidAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAADkJhdGNoRmVlTWludGVkAAAAAAACAAAACGludGVyZXN0AAAAEGJhdGNoX2ZlZV9taW50ZWQAAAACAAAAAAAAAA1iYXRjaF9tYW5hZ2VyAAAAAAAAEwAAAAEAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADlBvb2xSb2xlc0JvdW5kAAAAAAACAAAAC2FjdGl2ZV9wb29sAAAAAAtyb2xlc19ib3VuZAAAAAACAAAAAAAAAAVyb2xlcwAAAAAAB9AAAAAJUG9vbFJvbGVzAAAAAAAAAAAAAAAAAAAac3RhYmlsaXR5X3Bvb2xfeWllbGRfc3BsaXQAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAE0NvbGxhdGVyYWxEZXBvc2l0ZWQAAAAAAgAAAApjb2xsYXRlcmFsAAAAAAAJZGVwb3NpdGVkAAAAAAAABAAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAAAAAAAAEZnJvbQAAABMAAAAAAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAABRhY2NvdW50ZWRfY29sbGF0ZXJhbAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAE0NvbGxhdGVyYWxXaXRoZHJhd24AAAAAAgAAAApjb2xsYXRlcmFsAAAAAAAJd2l0aGRyYXduAAAAAAAABAAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAAAAAAAACdG8AAAAAABMAAAAAAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAABRhY2NvdW50ZWRfY29sbGF0ZXJhbAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAFEFnZ3JlZ2F0ZURlYnRVcGRhdGVkAAAAAgAAAARkZWJ0AAAAEWFnZ3JlZ2F0ZV91cGRhdGVkAAAAAAAAAgAAAAAAAAANcmVjb3JkZWRfZGVidAAAAAAAAAsAAAAAAAAAAAAAABF3ZWlnaHRlZF9kZWJ0X3N1bQAAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAFUFjdGl2ZVBvb2xJbml0aWFsaXplZAAAAAAAAAIAAAALYWN0aXZlX3Bvb2wAAAAAC2luaXRpYWxpemVkAAAAAAIAAAAAAAAADmNvbGxhdGVyYWxfc2FjAAAAAAATAAAAAQAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAF0FnZ3JlZ2F0ZUludGVyZXN0TWludGVkAAAAAAIAAAAIaW50ZXJlc3QAAAAQYWdncmVnYXRlX21pbnRlZAAAAAMAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAAAAAAFHN0YWJpbGl0eV9wb29sX3lpZWxkAAAACwAAAAAAAAAAAAAADXJvdXRlcl9hbW91bnQAAAAAAAALAAAAAAAAAAI=",
        "AAAAAAAAAAAAAAAEZGVidAAAAAAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAAFYWRtaW4AAAAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAFcm9sZXMAAAAAAAAAAAAAAQAAA+kAAAfQAAAACVBvb2xSb2xlcwAAAAAAAAM=",
        "AAAAAAAAAAAAAAAHdmVyc2lvbgAAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAAAAAAALcG9vbF90b3RhbHMAAAAAAAAAAAEAAAPpAAAH0AAAAApQb29sVG90YWxzAAAAAAAD",
        "AAAAAAAAAAAAAAALcm9sZXNfYm91bmQAAAAAAAAAAAEAAAAB",
        "AAAAAAAAAAAAAAALc2h1dGRvd25fYXQAAAAAAAAAAAEAAAPpAAAABgAAAAM=",
        "AAAAAAAAAAAAAAAMZGVmYXVsdF9wb29sAAAAAAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAANdHJvdmVfbWFuYWdlcgAAAAAAAAAAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAAOYnJhbmNoX21hbmFnZXIAAAAAAAAAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAAOY29sbGF0ZXJhbF9zYWMAAAAAAAAAAAABAAAD6QAAABMAAAAD",
        "AAAAAAAAAAAAAAAPc3RvcmFnZV92ZXJzaW9uAAAAAAAAAAABAAAD6QAAAAQAAAAD",
        "AAAAAAAAAAAAAAAQdG90YWxfZGVidF90YWtlbgAAAAAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAASY29sbGF0ZXJhbF9iYWxhbmNlAAAAAAAAAAAAAQAAA+kAAAfQAAAAEUNvbGxhdGVyYWxCYWxhbmNlAAAAAAAAAw==",
        "AAAAAAAAAAAAAAATYm9ycm93ZXJfb3BlcmF0aW9ucwAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAATc3Rhcl91c2RfY29udHJvbGxlcgAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAAAAAAAUYWNjb3VudGVkX2NvbGxhdGVyYWwAAAAAAAAAAQAAA+kAAAALAAAAAw==",
        "AAAAAAAAAAAAAAAUYWdncmVnYXRlX2RlYnRfc3RhdGUAAAAAAAAAAQAAA+kAAAfQAAAAEkFnZ3JlZ2F0ZURlYnRTdGF0ZQAAAAAAAw==",
        "AAAAAAAAAIhBcHByb3hpbWF0ZSBwb3N0LWNoYW5nZSBhdmVyYWdlIHJhdGUgdXNlZCB0byBxdW90ZSBhbiB1cGZyb250IGZlZS4KVGhlIGNhbGxlciBtdXN0IHBhc3MgYSB6ZXJvIHVwZnJvbnQgZmVlIHRvIGF2b2lkIGNpcmN1bGFyIGFjY291bnRpbmcuAAAAGGFwcHJveGltYXRlX2F2ZXJhZ2VfcmF0ZQAAAAEAAAAAAAAABmNoYW5nZQAAAAAH0AAAAAtUcm92ZUNoYW5nZQAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAAac3RhYmlsaXR5X3Bvb2xfeWllbGRfc3BsaXQAAAAAAAAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAAQcGVuZGluZ19pbnRlcmVzdAAAAAAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAMBFYmlzdS1jb21wYXRpYmxlIGFnZ3JlZ2F0ZS1pbnRlcmVzdCBjaGVja3BvaW50LiBUaGUgU3RhYmlsaXR5IFBvb2wKc2hhcmUgaXMgZGVsaXZlcmVkIHRocm91Z2ggdGhlIG5vcm1hbCBBY3RpdmVQb29sIC0+IFN0YWJpbGl0eVBvb2wKY2FsbGJhY2sgdXNlZCBieSBwcm90b2NvbCBvcGVyYXRpb25zIG91dHNpZGUgU3RhYmlsaXR5UG9vbC4AAAARbWludF9hZ2dfaW50ZXJlc3QAAAAAAAABAAAAAAAAAAhvcGVyYXRvcgAAABMAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAARcGVuZGluZ19iYXRjaF9mZWUAAAAAAAAAAAAAAQAAA+kAAAALAAAAAw==",
        "AAAAAAAAANVEZXByZWNhdGVkIHJvbGxpbmctdXBncmFkZSBhbGlhcyBmb3IgdGhlIHByZS12NSBzZWxlY3Rvci4KCktlZXAgdGhpcyBmb3Igb25lIHJlbGVhc2Ugc28gYW4gb2xkZXIgQnJhbmNoTWFuYWdlciBjYW4gc3RpbGwgc2V0dGxlCmludGVyZXN0IGFmdGVyIEFjdGl2ZVBvb2wgaXMgdXBncmFkZWQuIE5ldyBpbnRlZ3JhdGlvbnMgbXVzdCB1c2UKYG1pbnRfYWdnX2ludGVyZXN0YC4AAAAAAAAVbWludF9wZW5kaW5nX2ludGVyZXN0AAAAAAAAAQAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAA+kAAAALAAAAAw==",
        "AAAAAAAAAUlTZXR0bGVzIGEgY29tcGxldGUgYmF0Y2ggdHJhbnNpdGlvbiBpbiBvbmUgQWN0aXZlUG9vbCBpbnZvY2F0aW9uLgoKTW92aW5nIGJldHdlZW4gYSBiYXRjaCBhbmQgaW5kaXZpZHVhbCBhY2NvdW50aW5nIHByZXZpb3VzbHkgY2FsbGVkCnRoaXMgY29udHJhY3QgdHdpY2UsIHdoaWNoIG1hZGUgYSBvbmUtdHJvdmUgZXhpdCBleGNlZWQgU3RlbGxhcidzCnRlc3RuZXQgQ1BVIGJ1ZGdldC4gVGhlIGJvdW5kZWQgcGF5b3V0IGxpc3QgcHJlc2VydmVzIGV4YWN0IG1hbmFnZXIKZmVlcyB3aGlsZSBhZ2dyZWdhdGUgZGVidCBhbmQgaW50ZXJlc3QgYXJlIHNldHRsZWQgb25seSBvbmNlLgAAAAAAABhhY2NvdW50X2Zvcl9iYXRjaF9jaGFuZ2UAAAADAAAAAAAAAAhvcGVyYXRvcgAAABMAAAAAAAAABmNoYW5nZQAAAAAH0AAAAAtUcm92ZUNoYW5nZQAAAAAAAAAAC2ZlZV9wYXlvdXRzAAAAA+oAAAfQAAAADkJhdGNoRmVlUGF5b3V0AAAAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAAYYWNjb3VudF9mb3JfdHJvdmVfY2hhbmdlAAAAAwAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAAAAAAZjaGFuZ2UAAAAAB9AAAAALVHJvdmVDaGFuZ2UAAAAAAAAAAA1iYXRjaF9tYW5hZ2VyAAAAAAAD6AAAABMAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAXpTb3JvYmFuLXNwZWNpZmljIG5vLWNhbGxiYWNrIGNoZWNrcG9pbnQgZm9yIFN0YWJpbGl0eVBvb2wgZW50cnkgYW5kCmV4aXQuIENhbGxpbmcgdGhlIG5vcm1hbCBwYXRoIGZyb20gU3RhYmlsaXR5UG9vbCB3b3VsZCBhdHRlbXB0ClN0YWJpbGl0eVBvb2wgLT4gQWN0aXZlUG9vbCAtPiBTdGFiaWxpdHlQb29sIGNvbnRyYWN0IHJlLWVudHJ5LgoKVGhlIGV4YWN0IFN0YWJpbGl0eSBQb29sIHNoYXJlIGlzIG1pbnRlZCBiZWZvcmUgaXQgaXMgcmV0dXJuZWQuIFRoZQpjYWxsZXIgbXVzdCBhbGxvY2F0ZSB0aGUgcmV0dXJuZWQgYW1vdW50IGFnYWluc3QgaXRzIHByZS1tdXRhdGlvbgpkZXBvc2l0IHNuYXBzaG90cyBpbiB0aGUgc2FtZSBhdG9taWMgaW52b2NhdGlvbi4AAAAAABhtaW50X2FnZ19pbnRlcmVzdF9mb3Jfc3AAAAABAAAAAAAAAAhvcGVyYXRvcgAAABMAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAI9JcnJldmVyc2libHkgZnJlZXplcyBpbnRlcmVzdCBhY2NydWFsIGF0IHRoZSBjdXJyZW50IGxlZGdlciB0aW1lc3RhbXAuCkJyYW5jaE1hbmFnZXIgaXMgcmVzcG9uc2libGUgZm9yIGNoZWNraW5nIHRoZSBzaHV0ZG93biBjb2xsYXRlcmFsIHJhdGlvLgAAAAAMc2V0X3NodXRkb3duAAAAAQAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAA+kAAAAGAAAAAw==",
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
    deposit: this.txFromJSON<Result<void>>,
        withdraw: this.txFromJSON<Result<void>>,
        account_received: this.txFromJSON<Result<void>>,
        send_to_default_pool: this.txFromJSON<Result<void>>,
        extend_ttl: this.txFromJSON<null>,
        bind_roles: this.txFromJSON<Result<void>>,
        set_stability_pool_yield_split: this.txFromJSON<Result<void>>,
        debt: this.txFromJSON<Result<i128>>,
        admin: this.txFromJSON<Result<string>>,
        roles: this.txFromJSON<Result<PoolRoles>>,
        version: this.txFromJSON<u32>,
        pool_totals: this.txFromJSON<Result<PoolTotals>>,
        roles_bound: this.txFromJSON<boolean>,
        shutdown_at: this.txFromJSON<Result<u64>>,
        default_pool: this.txFromJSON<Result<string>>,
        trove_manager: this.txFromJSON<Result<string>>,
        branch_manager: this.txFromJSON<Result<string>>,
        collateral_sac: this.txFromJSON<Result<string>>,
        storage_version: this.txFromJSON<Result<u32>>,
        total_debt_taken: this.txFromJSON<Result<i128>>,
        collateral_balance: this.txFromJSON<Result<CollateralBalance>>,
        borrower_operations: this.txFromJSON<Result<string>>,
        star_usd_controller: this.txFromJSON<Result<string>>,
        accounted_collateral: this.txFromJSON<Result<i128>>,
        aggregate_debt_state: this.txFromJSON<Result<AggregateDebtState>>,
        approximate_average_rate: this.txFromJSON<Result<i128>>,
        stability_pool_yield_split: this.txFromJSON<Result<i128>>,
        pending_interest: this.txFromJSON<Result<i128>>,
        mint_agg_interest: this.txFromJSON<Result<i128>>,
        pending_batch_fee: this.txFromJSON<Result<i128>>,
        mint_pending_interest: this.txFromJSON<Result<i128>>,
        account_for_batch_change: this.txFromJSON<Result<i128>>,
        account_for_trove_change: this.txFromJSON<Result<i128>>,
        mint_agg_interest_for_sp: this.txFromJSON<Result<i128>>,
        set_shutdown: this.txFromJSON<Result<u64>>,
        cancel_upgrade: this.txFromJSON<Result<void>>,
        execute_upgrade: this.txFromJSON<Result<void>>,
        pending_upgrade: this.txFromJSON<Option<PendingUpgrade>>,
        propose_upgrade: this.txFromJSON<Result<void>>,
        upgrade_timelock: this.txFromJSON<u64>
  }
}