use protocol_shared::troves::Trove;
use soroban_sdk::{contractevent, Address};

use crate::types::Roles;

#[contractevent(topics = ["trove_manager", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    #[topic]
    pub collateral: Address,
    pub admin: Address,
}

#[contractevent(topics = ["trove_manager", "roles_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RolesBound {
    pub roles: Roles,
}

#[contractevent(topics = ["trove", "updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TroveUpdated {
    #[topic]
    pub trove_id: u32,
    pub trove: Trove,
}
