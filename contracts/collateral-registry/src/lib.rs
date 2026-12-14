#![no_std]

//! Global collateral-branch directory and mint-role authority for Lucent.
//!
//! Public entrypoints are grouped by responsibility; storage encoding and
//! validation remain internal so upgrades have one auditable compatibility
//! boundary.

mod admin;
mod auth;
mod branches;
mod constants;
mod emergency;
mod error;
mod events;
mod queries;
mod redemption;
mod storage;
mod ttl;
mod types;
mod upgrades;
mod validation;

use soroban_sdk::contract;

pub use constants::{
    BRANCH_ACTIVATION_TIMELOCK_SECONDS, CONTRACT_VERSION, MAX_BRANCHES_PER_BATCH, MAX_COLLATERALS,
    STORAGE_VERSION,
};
pub use error::Error;
pub use events::{
    AllBranchesPauseBatch, AllBranchesUnpauseBatch, BaseRateUpdated, BranchActivated,
    BranchFactorySet, BranchMintingPaused, BranchMintingUnpaused, BranchProposalCanceled,
    BranchProposed, LucentAdminProposed, LucentAdminTransferred, PauseGuardianChanged,
    RedemptionProcessed, RegistryInitialized,
};
pub use types::{AllBranchesBatchResult, Branch, PendingBranch, RegistryRedemptionResult};

#[contract]
pub struct CollateralRegistry;

#[cfg(test)]
mod test;
