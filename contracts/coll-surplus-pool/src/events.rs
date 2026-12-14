use soroban_sdk::{contractevent, Address};

#[contractevent(topics = ["surplus", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolInitialized {
    #[topic]
    pub collateral: Address,
    pub admin: Address,
    pub storage_version: u32,
}

#[contractevent(topics = ["surplus", "roles"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RolesBound {
    pub trove_manager: Address,
    pub borrower_operations: Address,
    pub branch_manager: Address,
}

#[contractevent(topics = ["surplus", "accounted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SurplusAccounted {
    #[topic]
    pub account: Address,
    pub amount: i128,
    pub claimable: i128,
    pub total_accounted: i128,
}

#[contractevent(topics = ["surplus", "claimed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralClaimed {
    #[topic]
    pub account: Address,
    pub amount: i128,
    pub total_accounted: i128,
}
