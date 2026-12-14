use protocol_shared::troves::{Batch, InterestBatchManager, InterestDelegate};
use soroban_sdk::{contractevent, Address};

use crate::types::Roles;

#[contractevent(topics = ["borrower_operations", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub collateral: Address,
    pub star_usd: Address,
    pub admin: Address,
}

#[contractevent(topics = ["borrower_operations", "bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ComponentsBound {
    pub roles: Roles,
}

#[contractevent(topics = ["interest", "delegate"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DelegateChanged {
    #[topic]
    pub trove_id: u32,
    pub delegate: Option<InterestDelegate>,
}

#[contractevent(topics = ["interest", "batch_manager"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchManagerRegistered {
    #[topic]
    pub manager: Address,
    pub configuration: InterestBatchManager,
}

#[contractevent(topics = ["interest", "batch_parameters"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchParametersUpdated {
    #[topic]
    pub manager: Address,
    pub batch: Batch,
    pub upfront_fee: i128,
}

#[contractevent(topics = ["interest", "batch_membership"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchMembershipChanged {
    #[topic]
    pub trove_id: u32,
    pub initiator: Address,
    pub old_manager: Option<Address>,
    pub new_manager: Option<Address>,
    pub upfront_fee: i128,
}
