use soroban_sdk::{contractevent, Address};

use crate::types::PoolRoles;

#[contractevent(topics = ["active_pool", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActivePoolInitialized {
    #[topic]
    pub collateral_sac: Address,
    pub admin: Address,
}

#[contractevent(topics = ["active_pool", "roles_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolRolesBound {
    pub roles: PoolRoles,
    pub stability_pool_yield_split: i128,
}

#[contractevent(topics = ["collateral", "deposited"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralDeposited {
    #[topic]
    pub operator: Address,
    pub from: Address,
    pub amount: i128,
    pub accounted_collateral: i128,
}

#[contractevent(topics = ["collateral", "withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralWithdrawn {
    #[topic]
    pub operator: Address,
    pub to: Address,
    pub amount: i128,
    pub accounted_collateral: i128,
}

#[contractevent(topics = ["debt", "increased"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DebtIncreased {
    #[topic]
    pub operator: Address,
    pub amount: i128,
    pub debt: i128,
}

#[contractevent(topics = ["debt", "decreased"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DebtDecreased {
    #[topic]
    pub operator: Address,
    pub amount: i128,
    pub debt: i128,
}

#[contractevent(topics = ["debt", "aggregate_updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AggregateDebtUpdated {
    pub recorded_debt: i128,
    pub weighted_debt_sum: i128,
}

#[contractevent(topics = ["interest", "aggregate_minted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AggregateInterestMinted {
    pub amount: i128,
    pub stability_pool_yield: i128,
    pub router_amount: i128,
}

#[contractevent(topics = ["interest", "batch_fee_minted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchFeeMinted {
    #[topic]
    pub batch_manager: Address,
    pub amount: i128,
}

#[contractevent(topics = ["active_pool", "shutdown"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShutdownSet {
    pub shutdown_at: u64,
}
