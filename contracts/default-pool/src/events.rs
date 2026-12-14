use soroban_sdk::{contractevent, Address};

#[contractevent(topics = ["default_pool", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DefaultPoolInitialized {
    #[topic]
    pub collateral_sac: Address,
    pub admin: Address,
}

#[contractevent(topics = ["default_pool", "roles_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DefaultPoolRolesBound {
    #[topic]
    pub active_pool: Address,
    pub trove_manager: Address,
}

#[contractevent(topics = ["default_pool", "collateral_received"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralReceived {
    pub amount: i128,
    pub accounted_collateral: i128,
}

#[contractevent(topics = ["default_pool", "collateral_sent"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralSent {
    pub amount: i128,
    pub accounted_collateral: i128,
}

#[contractevent(topics = ["default_pool", "debt_increased"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DebtIncreased {
    pub amount: i128,
    pub debt: i128,
}

#[contractevent(topics = ["default_pool", "debt_decreased"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DebtDecreased {
    pub amount: i128,
    pub debt: i128,
}
