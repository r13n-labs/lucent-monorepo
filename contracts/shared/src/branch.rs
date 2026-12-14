use soroban_sdk::{contractclient, contracttype, Address, Env};

use crate::price_feed::PriceFetch;
use crate::troves::{CoreComponents, RedemptionResult, RiskParameters};

/// One-ledger snapshot of the branch data needed to allocate a redemption.
/// Keeping these values in one call avoids repeated Wasm instantiation and
/// makes every value in the registry quote internally consistent.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionBranchState {
    pub total_debt: i128,
    pub unbacked_debt: i128,
    pub price: i128,
    pub redemption_fee_floor: i128,
    pub redeemable: bool,
    /// This invocation committed a new price-feed-failure shutdown.
    pub new_shutdown: bool,
}

#[contractclient(name = "BranchManagerClient")]
pub trait BranchManagerInterface {
    fn admin(env: Env) -> Address;
    fn price_feed(env: Env) -> Address;
    fn fetch_price(env: Env) -> PriceFetch;
    fn matches_components(env: Env, components: CoreComponents) -> bool;
    fn risk_parameters(env: Env) -> RiskParameters;
    fn trove_nft(env: Env) -> Address;
    fn bootstrapping(env: Env) -> bool;
    fn pause_minting_debt(env: Env, authority: Address);
    fn unpause_minting_debt(env: Env, authority: Address);
    fn minting_debt_allowed(env: Env) -> bool;
    fn shutdown_time(env: Env) -> u64;
    fn total_debt(env: Env) -> i128;
    fn unbacked_debt(env: Env) -> i128;
    fn redemption_price(env: Env) -> i128;
    fn redeemable(env: Env) -> bool;
    fn redemption_state(env: Env) -> RedemptionBranchState;
    fn redeem_collateral(
        env: Env,
        operator: Address,
        redeemer: Address,
        amount: i128,
        price: i128,
        redemption_rate: i128,
        max_iterations: u32,
    ) -> RedemptionResult;
}

#[contractclient(name = "StabilityPoolClient")]
pub trait StabilityPoolInterface {
    fn collateral(env: Env) -> Address;
    fn star_usd(env: Env) -> Address;
    fn branch_manager(env: Env) -> Address;
    fn matches_components(
        env: Env,
        active_pool: Address,
        trove_manager: Address,
        star_usd_controller: Address,
        branch_manager: Address,
    ) -> bool;
    fn minimum_reserve(env: Env) -> i128;
    fn total_deposits(env: Env) -> i128;
    fn set_minimum_reserve(env: Env, operator: Address, amount: i128);
    fn trigger_yield(env: Env, operator: Address, amount: i128);
    fn offset(env: Env, operator: Address, debt: i128, collateral: i128);
}
