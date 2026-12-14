use soroban_sdk::{contracttype, Address};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roles {
    pub borrower_operations: Address,
    pub trove_nft: Address,
    pub active_pool: Address,
    pub default_pool: Address,
    pub branch_manager: Address,
    pub sorted_troves: Address,
}
