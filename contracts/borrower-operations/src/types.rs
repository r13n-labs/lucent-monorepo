use soroban_sdk::{contracttype, Address};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roles {
    pub trove_manager: Address,
    pub trove_nft: Address,
    pub active_pool: Address,
    pub default_pool: Address,
    pub collateral_surplus_pool: Address,
    pub price_feed: Address,
    pub branch_manager: Address,
    pub star_usd_controller: Address,
}
