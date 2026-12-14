//! # Lucent lens
//!
//! A stateless, read-only batching contract for the Lucent keepers. A Soroban
//! transaction invokes one host function, so a keeper that needs a dozen
//! protocol views pays a dozen `simulateTransaction` round trips. The lens
//! performs those views as cross-contract calls inside one simulation and
//! returns them as a typed struct.
//!
//! ## What the lens is and is not
//!
//! * It has **no storage, no constructor, no admin, no upgrade path and no
//!   authorization**. It never calls `require_auth`, moves no token, and
//!   calls only the view-shaped functions declared in `interfaces.rs`.
//! * The protocol contract addresses are **arguments** of each call, not
//!   lens state. A lens that fixed them at construction would need instance
//!   storage (and its TTL upkeep), would be bound to one deployment, and would
//!   make a wrong constructor argument permanent. As arguments, the lens is a
//!   pure function of its inputs and the chain; the keeper supplies the
//!   addresses it already pins from its reviewed deployment manifest, and
//!   verifies the lens's own Wasm hash separately.
//! * Every protocol-derived field is a per-field result (`Read*::Ok` or
//!   `Failed(code)`). One failing sub-read, a wrong address or a callee that
//!   traps never hides the other fields and is never confusable with a value.
//!   A callee that exhausts the transaction budget is not recoverable by any
//!   contract: the whole call fails, and the keeper reads directly instead.
//!
//! ## Side effects of price reads
//!
//! The protocol's price reads (`BranchManager::fetch_price`,
//! `redemption_state`, `redemption_price`, and what they call on the price
//! feed) are **not pure**: executed for real they refresh the feed's last
//! accepted quote, extend TTLs and can commit a permanent price-feed failure.
//! There is no side-effect-free equivalent of the live price, because the
//! production feed's own `price()` commits the same way.
//!
//! The lens calls them and therefore inherits the effect, which gives a caller
//! nothing new: each of those functions is permissionless and takes no caller
//! identity, so anyone can already invoke it directly with the same outcome.
//! The lens holds no authority that the callee would check (the feed only
//! accepts the branch manager as operator, and the branch manager supplies
//! itself), forwards none, and so cannot widen what an arbitrary caller can
//! do. The keeper only ever *simulates* the lens, which persists nothing.
#![no_std]

pub mod interfaces;
mod liquidation;
mod reads;
mod redemption;

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod test;

use soroban_sdk::{contract, contracterror, contractimpl, Address, Env, Vec};

pub use liquidation::{LiquidationTargets, LiquidationView};
pub use reads::{
    ReadAddress, ReadAddresses, ReadBool, ReadBranch, ReadI128, ReadLatestTrove, ReadOptionU32,
    ReadPriceFetch, ReadRedemptionState, ReadU32, ReadU64, FAILED_DECODE, FAILED_HOST,
};
pub use redemption::{
    RedemptionBranchView, RedemptionTargets, RedemptionView, TroveRead, WalkEnd, MAX_BRANCHES,
    MAX_TARGETS,
};

/// Bumped whenever a view's shape or meaning changes.
pub const LENS_VERSION: u32 = 1;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// More branches than the registry can hold were passed.
    TooManyBranches = 1,
}

#[contract]
pub struct LucentLens;

#[contractimpl]
impl LucentLens {
    pub fn version() -> u32 {
        LENS_VERSION
    }

    /// The liquidation keeper's per-ledger view of one branch.
    pub fn liquidation_view(env: Env, targets: LiquidationTargets) -> LiquidationView {
        liquidation::view(&env, &targets)
    }

    /// The redemption keeper's snapshot inputs for every branch of a registry.
    /// `requested_debt` is the amount the keeper quotes; `max_targets` bounds
    /// the troves returned per branch (clamped to `MAX_TARGETS`).
    pub fn redemption_view(
        env: Env,
        registry: Address,
        branches: Vec<RedemptionTargets>,
        requested_debt: i128,
        max_targets: u32,
    ) -> Result<RedemptionView, Error> {
        redemption::view(&env, &registry, &branches, requested_debt, max_targets)
    }
}
