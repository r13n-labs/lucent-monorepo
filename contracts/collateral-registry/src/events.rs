use soroban_sdk::{contractevent, Address, Vec};

use crate::types::Branch;
use crate::types::RegistryRedemptionResult;

#[contractevent(topics = ["registry", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegistryInitialized {
    #[topic]
    pub star_usd: Address,
    pub lucent_admin: Address,
    pub initial_collaterals: Vec<Address>,
}

#[contractevent(topics = ["admin", "proposed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LucentAdminProposed {
    #[topic]
    pub current_admin: Address,
    pub pending_admin: Address,
}

#[contractevent(topics = ["admin", "transferred"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LucentAdminTransferred {
    #[topic]
    pub new_admin: Address,
    pub old_admin: Address,
}

#[contractevent(topics = ["factory", "set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchFactorySet {
    #[topic]
    pub branch_factory: Address,
}

#[contractevent(topics = ["branch", "proposed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchProposed {
    #[topic]
    pub token: Address,
    pub branch: Branch,
    pub proposed_at: u64,
    pub executable_at: u64,
}

#[contractevent(topics = ["branch", "canceled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchProposalCanceled {
    #[topic]
    pub token: Address,
}

#[contractevent(topics = ["branch", "activated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchActivated {
    #[topic]
    pub token: Address,
    pub index: u32,
    pub branch: Branch,
}

#[contractevent(topics = ["minting", "guardian_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseGuardianChanged {
    #[topic]
    pub old_guardian: Address,
    pub new_guardian: Address,
}

#[contractevent(topics = ["minting", "branch_paused"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchMintingPaused {
    #[topic]
    pub token: Address,
    pub branch_manager: Address,
}

#[contractevent(topics = ["minting", "branch_unpaused"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchMintingUnpaused {
    #[topic]
    pub token: Address,
    pub branch_manager: Address,
}

#[contractevent(topics = ["minting", "pause_all_batch"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllBranchesPauseBatch {
    pub start_index: u32,
    pub branches_processed: u32,
    pub next_index: u32,
    pub end_reached: bool,
}

#[contractevent(topics = ["minting", "unpause_all_batch"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllBranchesUnpauseBatch {
    pub start_index: u32,
    pub branches_processed: u32,
    pub next_index: u32,
    pub end_reached: bool,
}

#[contractevent(topics = ["redemption", "registry"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionProcessed {
    #[topic]
    pub redeemer: Address,
    pub result: RegistryRedemptionResult,
}

#[contractevent(topics = ["redemption", "base_rate"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BaseRateUpdated {
    pub base_rate: i128,
    pub fee_operation_time: u64,
}
