use crate::troves::{BatchFeePayout, TroveChange};
use soroban_sdk::{contractclient, contracttype, Address, Env, Vec};

/// Existing pool debt and accounted collateral, read in one invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolTotals {
    pub debt: i128,
    pub collateral: i128,
}

/// Stable inter-contract surface for branch components that use ActivePool.
///
/// Configuration, administration, upgrades, and future interest accounting are
/// intentionally not part of this client. Callers should depend only on the
/// economic operations they need to orchestrate atomically.
#[contractclient(name = "ActivePoolClient")]
pub trait ActivePoolInterface {
    fn collateral_sac(env: Env) -> Address;
    fn roles_bound(env: Env) -> bool;
    fn borrower_operations(env: Env) -> Address;
    fn trove_manager(env: Env) -> Address;
    fn default_pool(env: Env) -> Address;
    fn branch_manager(env: Env) -> Address;
    fn star_usd_controller(env: Env) -> Address;
    fn stability_pool_yield_split(env: Env) -> i128;
    fn accounted_collateral(env: Env) -> i128;
    fn debt(env: Env) -> i128;
    fn pool_totals(env: Env) -> PoolTotals;
    fn pending_interest(env: Env) -> i128;
    fn pending_batch_fee(env: Env) -> i128;
    fn total_debt_taken(env: Env) -> i128;
    fn shutdown_at(env: Env) -> u64;

    fn deposit(env: Env, operator: Address, from: Address, amount: i128);
    fn account_received(env: Env, operator: Address, amount: i128);
    fn withdraw(env: Env, operator: Address, to: Address, amount: i128);
    fn send_to_default_pool(env: Env, operator: Address, amount: i128);
    fn account_for_trove_change(
        env: Env,
        operator: Address,
        change: TroveChange,
        batch_manager: Option<Address>,
    ) -> i128;
    fn account_for_batch_change(
        env: Env,
        operator: Address,
        change: TroveChange,
        fee_payouts: Vec<BatchFeePayout>,
    ) -> i128;
    fn mint_agg_interest(env: Env, operator: Address) -> i128;
    /// Deprecated rolling-upgrade alias. New callers use `mint_agg_interest`.
    fn mint_pending_interest(env: Env, operator: Address) -> i128;
    fn mint_agg_interest_for_sp(env: Env, operator: Address) -> i128;
    fn set_stability_pool_yield_split(env: Env, operator: Address, value: i128);
    fn set_shutdown(env: Env, operator: Address) -> u64;
    fn approximate_average_rate(env: Env, change: TroveChange) -> i128;
}

/// Stable inter-contract surface for redistribution custody.
#[contractclient(name = "DefaultPoolClient")]
pub trait DefaultPoolInterface {
    fn collateral_sac(env: Env) -> Address;
    fn roles_bound(env: Env) -> bool;
    fn active_pool(env: Env) -> Address;
    fn trove_manager(env: Env) -> Address;
    fn accounted_collateral(env: Env) -> i128;
    fn debt(env: Env) -> i128;
    fn pool_totals(env: Env) -> PoolTotals;

    fn receive_collateral(env: Env, operator: Address, amount: i128);
    fn send_to_active_pool(env: Env, operator: Address, amount: i128);
    fn increase_debt(env: Env, operator: Address, amount: i128) -> i128;
    fn decrease_debt(env: Env, operator: Address, amount: i128) -> i128;
}

/// Stable inter-contract surface for liquidation and borrower claim flows.
#[contractclient(name = "CollSurplusPoolClient")]
pub trait CollSurplusPoolInterface {
    fn collateral(env: Env) -> Address;
    fn roles_bound(env: Env) -> bool;
    fn trove_manager(env: Env) -> Address;
    fn borrower_operations(env: Env) -> Address;
    fn branch_manager(env: Env) -> Address;
    fn claimable(env: Env, account: Address) -> i128;
    fn total_accounted(env: Env) -> i128;

    fn account_surplus(env: Env, operator: Address, account: Address, amount: i128);
    fn claim(env: Env, borrower_operations: Address, account: Address) -> i128;
}
