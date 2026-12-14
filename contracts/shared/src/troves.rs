use soroban_sdk::{contractclient, contracttype, Address, Env};

/// Risk-rate precision is independent from token and price precision.
pub const RATE_DECIMALS: u32 = 14;
pub const RATE_SCALE: i128 = 100_000_000_000_000;
/// Borrower interest can exceed 100% APR. This 250% ceiling matches the pinned
/// Ebisu maximum; fee fractions and yield splits retain their separate limits.
pub const MAX_ANNUAL_INTEREST_RATE: i128 = RATE_SCALE * 5 / 2;
/// Fixed 0.5% collateral share paid to a successful liquidator, matching
/// Ebisu's protocol-wide liquidation incentive.
pub const COLLATERAL_GAS_COMPENSATION_DIVISOR: i128 = 200;

/// Immutable risk boundary used by the first single-collateral trove slice.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RiskParameters {
    /// Minimum collateral ratio, scaled by `RATE_SCALE`.
    pub minimum_collateral_ratio: i128,
    /// System critical collateral ratio, scaled by `RATE_SCALE`.
    pub critical_collateral_ratio: i128,
    /// Irreversible shutdown threshold, scaled by `RATE_SCALE`.
    pub shutdown_collateral_ratio: i128,
    /// Additional collateral-ratio buffer for batched troves.
    pub batch_collateral_ratio_buffer: i128,
    /// Minimum non-zero trove debt in starUSD base units.
    pub minimum_debt: i128,
    /// Maximum aggregate active debt in starUSD base units.
    pub debt_cap: i128,
    pub minimum_annual_interest_rate: i128,
    pub maximum_annual_interest_rate: i128,
    pub maximum_annual_batch_fee: i128,
    /// Minimum interval chosen at batch-manager registration, in seconds.
    /// Individual delegates use the owner's interval without this floor.
    pub minimum_rate_change_period: u64,
    /// Window after opening or a rate change during which an early-change fee applies.
    pub rate_change_cooldown: u64,
    pub upfront_interest_period: u64,
    pub stability_pool_yield_split: i128,
    pub liquidation_penalty_sp: i128,
    pub liquidation_penalty_redist: i128,
    /// Must equal `COLLATERAL_GAS_COMPENSATION_DIVISOR`. It remains in the
    /// serialized parameter set for ABI compatibility, but is not governable.
    pub collateral_gas_comp_divisor: i128,
    pub collateral_gas_comp_cap: i128,
    pub minimum_stability_pool_balance: i128,
    pub urgent_redemption_bonus: i128,
    pub redemption_fee_floor: i128,
}

/// Shared identity tuple for the trove and policy contracts that must agree
/// on one branch. Keeping it typed avoids long, order-sensitive address lists
/// at deployment verification boundaries.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CoreComponents {
    pub borrower_operations: Address,
    pub trove_manager: Address,
    pub trove_nft: Address,
    pub active_pool: Address,
    pub default_pool: Address,
    pub collateral_surplus_pool: Address,
    pub price_feed: Address,
    pub star_usd_controller: Address,
}

/// One atomic trove adjustment. Every field is an unsigned economic amount
/// represented as a non-negative `i128`; opposing fields cannot both be set.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Adjustment {
    pub collateral_deposit: i128,
    pub collateral_withdrawal: i128,
    pub debt_increase: i128,
    pub debt_repayment: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderingHint {
    /// Neighbor with an interest rate less than or equal to this trove.
    pub previous_id: Option<u32>,
    /// Neighbor with an interest rate greater than or equal to this trove.
    pub next_id: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenTroveRequest {
    pub owner: Address,
    /// starUSD delivered to the owner, excluding the upfront fee.
    pub borrowed_amount: i128,
    pub collateral_amount: i128,
    pub annual_interest_rate: i128,
    pub upfront_fee: i128,
    pub batch_manager: Option<Address>,
    pub ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdjustTroveRequest {
    pub trove_id: u32,
    pub adjustment: Adjustment,
    pub new_annual_rate: Option<i128>,
    pub upfront_fee: i128,
    pub ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BorrowerOpenTroveRequest {
    pub owner: Address,
    pub collateral_amount: i128,
    pub borrowed_amount: i128,
    pub annual_interest_rate: i128,
    pub maximum_upfront_fee: i128,
    pub batch_manager: Option<Address>,
    pub ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BorrowerAdjustTroveRequest {
    pub caller: Address,
    pub trove_id: u32,
    pub adjustment: Adjustment,
    pub new_annual_rate: Option<i128>,
    pub maximum_upfront_fee: i128,
    pub ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchUpdateRequest {
    pub manager: Address,
    pub annual_interest_rate: i128,
    pub annual_management_fee: i128,
    pub maximum_upfront_fee: i128,
    pub ordering_hints: soroban_sdk::Vec<OrderingHint>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchSwitchRequest {
    pub owner: Address,
    pub trove_id: u32,
    pub new_batch_manager: Option<Address>,
    pub individual_interest_rate: i128,
    pub maximum_upfront_fee: i128,
    pub ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TroveStatus {
    NonExistent,
    Active,
    Zombie,
    ClosedByOwner,
    ClosedByLiquidation,
}

/// Branch-local trove record. Trove IDs intentionally match the `u32`
/// identifier required by the Soroban NFT standard used for transferable
/// ownership.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trove {
    pub id: u32,
    pub collateral: i128,
    pub debt: i128,
    pub stake: i128,
    pub status: TroveStatus,
    pub created_at: u64,
    pub updated_at: u64,
    pub last_debt_update_at: u64,
    pub last_rate_change_at: u64,
    pub annual_interest_rate: i128,
    pub batch_manager: Option<Address>,
    pub batch_debt_shares: i128,
    pub reward_snapshot_collateral: i128,
    pub reward_snapshot_debt: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LatestTrove {
    pub trove: Trove,
    pub entire_collateral: i128,
    pub entire_debt: i128,
    pub redistributed_collateral_gain: i128,
    pub redistributed_debt_gain: i128,
    pub accrued_interest: i128,
    pub accrued_batch_management_fee: i128,
    pub weighted_recorded_debt: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InterestDelegate {
    pub account: Address,
    pub minimum_rate: i128,
    pub maximum_rate: i128,
    pub minimum_change_period: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InterestBatchManager {
    pub manager: Address,
    pub minimum_rate: i128,
    pub maximum_rate: i128,
    pub minimum_change_period: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Batch {
    pub manager: Address,
    pub recorded_debt: i128,
    pub collateral: i128,
    pub annual_interest_rate: i128,
    pub annual_management_fee: i128,
    pub total_debt_shares: i128,
    pub last_debt_update_at: u64,
    pub last_rate_change_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LatestBatch {
    pub batch: Batch,
    pub debt_without_redistribution: i128,
    pub accrued_interest: i128,
    pub accrued_management_fee: i128,
    pub weighted_recorded_debt: i128,
    pub weighted_management_fee: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TroveChange {
    pub collateral_increase: i128,
    pub collateral_decrease: i128,
    pub debt_increase: i128,
    pub debt_decrease: i128,
    pub upfront_fee: i128,
    pub redist_collateral_gain: i128,
    pub redist_debt_gain: i128,
    pub accrued_batch_management_fee: i128,
    pub old_weighted_recorded_debt: i128,
    pub new_weighted_recorded_debt: i128,
    pub old_weighted_batch_fee: i128,
    pub new_weighted_batch_fee: i128,
}

/// One bounded management-fee payout settled while a trove moves between
/// batch and individual accounting. A batch switch can involve at most the
/// old and new managers, so callers must never supply more than two entries.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchFeePayout {
    pub manager: Address,
    pub amount: i128,
}

impl TroveChange {
    pub fn zero() -> Self {
        Self {
            collateral_increase: 0,
            collateral_decrease: 0,
            debt_increase: 0,
            debt_decrease: 0,
            upfront_fee: 0,
            redist_collateral_gain: 0,
            redist_debt_gain: 0,
            accrued_batch_management_fee: 0,
            old_weighted_recorded_debt: 0,
            new_weighted_recorded_debt: 0,
            old_weighted_batch_fee: 0,
            new_weighted_batch_fee: 0,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CloseTroveResult {
    pub owner: Address,
    pub collateral: i128,
    pub debt: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidationTotals {
    pub debt_offset: i128,
    pub debt_redistributed: i128,
    pub collateral_to_sp: i128,
    pub collateral_redistributed: i128,
    pub collateral_surplus: i128,
    pub collateral_compensation: i128,
    pub troves_liquidated: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionResult {
    pub requested_debt: i128,
    pub redeemed_debt: i128,
    pub collateral_sent: i128,
    pub collateral_fee: i128,
    pub iterations: u32,
}

#[contractclient(name = "TroveManagerClient")]
pub trait TroveManagerInterface {
    fn collateral_sac(env: Env) -> Address;
    fn matches_components(
        env: Env,
        borrower_operations: Address,
        active_pool: Address,
        default_pool: Address,
        trove_nft: Address,
    ) -> bool;
    fn matches_ownership_components(
        env: Env,
        borrower_operations: Address,
        trove_nft: Address,
    ) -> bool;
    fn active_count(env: Env) -> u64;
    fn last_zombie_trove(env: Env) -> Option<u32>;
    fn total_stakes(env: Env) -> i128;
    fn trove(env: Env, trove_id: u32) -> Trove;
    fn latest_trove(env: Env, trove_id: u32) -> LatestTrove;
    fn extend_trove_ttl(env: Env, trove_id: u32);
    fn extend_batch_ttl(env: Env, manager: Address);
    fn latest_batch(env: Env, manager: Address) -> LatestBatch;
    fn batch_can_be_kicked(env: Env, manager: Address) -> bool;

    fn open_trove(env: Env, operator: Address, request: OpenTroveRequest) -> Trove;
    fn adjust_trove(env: Env, operator: Address, request: AdjustTroveRequest) -> Trove;
    fn close_trove(env: Env, operator: Address, trove_id: u32) -> CloseTroveResult;
    fn register_batch(
        env: Env,
        operator: Address,
        manager: Address,
        annual_rate: i128,
        annual_fee: i128,
    );
    fn set_batch_parameters(
        env: Env,
        operator: Address,
        manager: Address,
        annual_rate: i128,
        annual_fee: i128,
        upfront_fee: i128,
        ordering_hints: soroban_sdk::Vec<OrderingHint>,
    ) -> Batch;
    fn switch_batch(
        env: Env,
        operator: Address,
        trove_id: u32,
        new_manager: Option<Address>,
        individual_rate: i128,
        upfront_fee: i128,
        ordering_hint: OrderingHint,
    ) -> Trove;

    fn close_trove_for_liquidation(env: Env, operator: Address, trove_id: u32) -> CloseTroveResult;
    fn redistribute(env: Env, operator: Address, debt: i128, collateral: i128);
    fn snapshot_after_liquidation(env: Env, operator: Address);
    fn redeem_trove(
        env: Env,
        operator: Address,
        trove_id: u32,
        debt_lot: i128,
        collateral_lot: i128,
        minimum_debt: i128,
    ) -> Trove;
}

#[contractclient(name = "BorrowerOperationsClient")]
pub trait BorrowerOperationsInterface {
    fn collateral_sac(env: Env) -> Address;
    fn star_usd_sac(env: Env) -> Address;
    fn components_bound(env: Env) -> bool;
    fn matches_components(env: Env, components: CoreComponents, branch_manager: Address) -> bool;
    fn risk_parameters(env: Env) -> RiskParameters;

    fn open_trove(env: Env, request: BorrowerOpenTroveRequest) -> Trove;
    fn adjust_trove(env: Env, request: BorrowerAdjustTroveRequest) -> Trove;
    fn close_trove(env: Env, owner: Address, trove_id: u32, maximum_debt: i128)
        -> CloseTroveResult;
    fn extend_trove_ttl(env: Env, trove_id: u32);
    fn claim_surplus(env: Env, owner: Address) -> i128;
    fn on_liquidated(env: Env, operator: Address, trove_id: u32);
}
