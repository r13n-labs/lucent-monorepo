#![no_std]

//! On-chain metadata for Lucent trove NFTs, in the role of Ebisu's
//! `MetadataNFT`. TroveNFT passes a token's owner and latest trove state; the
//! renderer adds the branch price and risk limits and returns the complete
//! `token_uri`: base64 JSON whose image is a base64 SVG card. Nothing is
//! stored per token and nothing is fetched off-chain, so minting costs the
//! same and the card is rebuilt from live state on every read.

extern crate alloc;

mod art;
mod card;
mod fixed;
mod text;

use protocol_shared::{
    branch::BranchManagerClient,
    price_feed::PriceFeedClient,
    troves::{LatestTrove, TroveStatus},
};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Env,
    Executable, String,
};

use card::Card;

const CONTRACT_VERSION: u32 = 1;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;

/// SHA-256 of the mainnet and testnet passphrases (the ledger network id).
const MAINNET_ID: [u8; 32] = [
    122, 195, 57, 151, 84, 78, 49, 117, 210, 102, 189, 2, 36, 57, 178, 44, 219, 22, 80, 140, 1, 22,
    63, 38, 229, 203, 42, 62, 16, 69, 169, 121,
];
const TESTNET_ID: [u8; 32] = [
    206, 224, 48, 45, 89, 132, 77, 50, 189, 202, 145, 92, 130, 3, 221, 68, 179, 63, 187, 126, 220,
    25, 5, 30, 163, 122, 190, 223, 40, 236, 212, 114,
];

#[contract]
pub struct TroveNftRenderer;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    BranchManager,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidBranchManager = 1,
    TroveNotOpen = 2,
    TroveIdMismatch = 3,
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

fn network(env: &Env) -> &'static str {
    match env.ledger().network_id().to_array() {
        MAINNET_ID => "mainnet",
        TESTNET_ID => "testnet",
        _ => "local",
    }
}

/// The feed's current price, falling back to its last good price; `None`
/// leaves the collateral ratio off the card instead of failing the read.
fn price(env: &Env, price_feed: &Address) -> Option<i128> {
    let feed = PriceFeedClient::new(env, price_feed);
    let price = match feed.try_price() {
        Ok(Ok(value)) => value.price,
        _ => match feed.try_last_good_price() {
            Ok(Ok(value)) => value.price,
            _ => return None,
        },
    };
    (price > 0).then_some(price)
}

#[contractimpl]
impl TroveNftRenderer {
    /// `branch_manager` supplies the price feed and the risk parameters.
    pub fn __constructor(env: Env, branch_manager: Address) {
        if !matches!(branch_manager.executable(), Some(Executable::Wasm(_))) {
            panic_with_error!(&env, Error::InvalidBranchManager);
        }
        env.storage()
            .instance()
            .set(&DataKey::BranchManager, &branch_manager);
        extend_instance(&env);
    }

    pub fn token_uri(
        env: Env,
        token_id: u32,
        owner: Address,
        trove: LatestTrove,
    ) -> Result<String, Error> {
        if trove.trove.id != token_id {
            return Err(Error::TroveIdMismatch);
        }
        let zombie = match trove.trove.status {
            TroveStatus::Active => false,
            TroveStatus::Zombie => true,
            _ => return Err(Error::TroveNotOpen),
        };
        let branch = BranchManagerClient::new(&env, &Self::branch_manager(env.clone()));
        let risk = branch.risk_parameters();
        let collateral_ratio = match price(&env, &branch.price_feed()) {
            Some(price) if trove.entire_debt > 0 => trove
                .entire_collateral
                .checked_mul(price)
                .map(|value| value / trove.entire_debt),
            _ => None,
        };
        let owner = owner.to_string();
        let mut strkey = [0u8; 69];
        let strkey = &mut strkey[..(owner.len() as usize).min(69)];
        owner.copy_into_slice(strkey);
        let card = Card {
            id: token_id,
            network: network(&env),
            zombie,
            collateral: trove.entire_collateral,
            debt: trove.entire_debt,
            annual_interest_rate: trove.trove.annual_interest_rate,
            owner: strkey,
            collateral_ratio,
            minimum_collateral_ratio: risk.minimum_collateral_ratio,
            critical_collateral_ratio: risk.critical_collateral_ratio,
        };
        extend_instance(&env);
        Ok(String::from_bytes(&env, &card.token_uri()))
    }

    pub fn branch_manager(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::BranchManager)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidBranchManager))
    }

    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }
}

#[cfg(test)]
mod test;
