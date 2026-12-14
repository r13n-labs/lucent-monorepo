use soroban_sdk::{contractevent, Address};

#[contractevent(topics = ["oracle", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceFeedInitialized {
    #[topic]
    pub xlm_sac: Address,
    pub admin: Address,
    pub initial_price: i128,
    pub updated_at: u64,
    pub max_age: u64,
    pub decimals: u32,
}

#[contractevent(topics = ["oracle", "price"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceUpdated {
    pub price: i128,
    pub updated_at: u64,
}

#[contractevent(topics = ["oracle", "failure_reported"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceFeedFailureReported {
    #[topic]
    pub branch_manager: Address,
    pub shutdown_at: u64,
}
