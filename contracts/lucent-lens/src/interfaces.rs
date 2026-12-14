//! The exact protocol surface the lens reads, and nothing else.
//!
//! Every function here is a view of a deployed Lucent contract. Declaring the
//! interface locally (instead of importing each contract's client) keeps the
//! lens's dependency on the protocol auditable in one file: there is no
//! mutating function in this module, so the lens cannot call one.
use protocol_shared::{
    branch::RedemptionBranchState,
    price_feed::PriceFetch,
    registry::Branch,
    troves::{LatestTrove, RiskParameters},
};
use soroban_sdk::{contractclient, Address, Env, Vec};

#[contractclient(name = "BranchManagerView")]
pub trait BranchManagerInterface {
    fn version(env: Env) -> u32;
    fn risk_parameters(env: Env) -> RiskParameters;
    fn shutdown_time(env: Env) -> u64;
    fn shutdown_price(env: Env) -> i128;
    /// Permissionless on the protocol. It may commit a permanent price-feed
    /// failure when executed for real; see the crate documentation.
    fn fetch_price(env: Env) -> PriceFetch;
    fn bootstrapping(env: Env) -> bool;
    fn minting_debt_allowed(env: Env) -> bool;
    fn pause_guardian(env: Env) -> Address;
    /// Permissionless, same note as `fetch_price`.
    fn redemption_state(env: Env) -> RedemptionBranchState;
    /// Permissionless, same note as `fetch_price`.
    fn redemption_price(env: Env) -> i128;
}

#[contractclient(name = "TroveManagerView")]
pub trait TroveManagerInterface {
    fn version(env: Env) -> u32;
    fn active_count(env: Env) -> u64;
    fn last_zombie_trove(env: Env) -> Option<u32>;
    fn latest_trove(env: Env, trove_id: u32) -> LatestTrove;
}

#[contractclient(name = "SortedTrovesView")]
pub trait SortedTrovesInterface {
    fn version(env: Env) -> u32;
    fn head(env: Env) -> Option<u32>;
    fn next(env: Env, trove_id: u32) -> Option<u32>;
}

#[contractclient(name = "PriceFeedVersionView")]
pub trait PriceFeedVersionInterface {
    fn version(env: Env) -> u32;
}

#[contractclient(name = "StabilityPoolView")]
pub trait StabilityPoolInterface {
    fn total_deposits(env: Env) -> i128;
}

#[contractclient(name = "RegistryView")]
pub trait CollateralRegistryInterface {
    fn version(env: Env) -> u32;
    fn star_usd(env: Env) -> Address;
    fn get_tokens(env: Env) -> Vec<Address>;
    fn get_branch(env: Env, token: Address) -> Branch;
    fn is_branch_active(env: Env, token: Address) -> bool;
    fn base_rate(env: Env) -> i128;
    fn decayed_base_rate(env: Env) -> i128;
    fn redemption_iteration_limit(env: Env) -> u32;
    /// Computes against the branch's `redemption_state`; permissionless.
    fn preview_branch_redemption_rate(env: Env, token: Address, amount: i128) -> i128;
}
