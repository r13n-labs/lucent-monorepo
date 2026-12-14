use soroban_sdk::{contracttype, Address};

/// Contracts permitted to move ActivePool state for one collateral branch.
///
/// These addresses are bound once after all branch contracts have been
/// deployed. They are immutable in storage version 1.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolRoles {
    pub borrower_operations: Address,
    pub trove_manager: Address,
    pub stability_pool: Address,
    pub default_pool: Address,
    pub branch_manager: Address,
    pub star_usd_controller: Address,
    /// Passive recipient of the non-Stability-Pool interest share. It may be
    /// a ledger treasury account or a downstream Wasm distribution contract.
    pub interest_router: Address,
}

/// Reconciliation view between protocol accounting and the SAC ledger.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralBalance {
    pub accounted: i128,
    pub actual: i128,
    /// Unsolicited SAC transfers are reported as surplus and are never silently
    /// incorporated into borrower collateral accounting.
    pub surplus: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AggregateDebtState {
    pub recorded_debt: i128,
    pub weighted_debt_sum: i128,
    pub last_update_at: u64,
    pub batch_management_fees: i128,
    pub weighted_batch_fee_sum: i128,
    pub last_batch_fee_update_at: u64,
    pub total_debt_taken: i128,
    pub shutdown_at: u64,
}
