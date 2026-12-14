use protocol_shared::price_feed::{PriceData, PriceFetch};
use soroban_sdk::{contractimpl, symbol_short, Address, Env, Symbol};

use crate::{
    constants::{CONTRACT_VERSION, PRICE_DECIMALS},
    storage, Error, XlmUsdTestOracle, XlmUsdTestOracleArgs, XlmUsdTestOracleClient,
};

#[contractimpl]
impl XlmUsdTestOracle {
    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        storage::read_storage_version(&env)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        storage::read_admin(&env)
    }

    pub fn asset(env: Env) -> Result<Address, Error> {
        storage::read_xlm_sac(&env)
    }

    pub fn quote() -> Symbol {
        symbol_short!("USD")
    }

    pub fn decimals() -> u32 {
        PRICE_DECIMALS
    }

    pub fn max_age(env: Env) -> Result<u64, Error> {
        storage::read_max_age(&env)
    }

    pub fn last_good_price(env: Env) -> Result<PriceData, Error> {
        storage::read_price(&env)
    }

    pub fn price(env: Env) -> Result<PriceData, Error> {
        if let Some(price) = storage::terminal_price(&env) {
            return Ok(price);
        }
        let price = storage::read_price(&env)?;
        let expires_at = price
            .updated_at
            .checked_add(storage::read_max_age(&env)?)
            .ok_or(Error::ArithmeticOverflow)?;
        if env.ledger().timestamp() > expires_at {
            return Err(Error::StalePrice);
        }
        Ok(price)
    }

    pub fn fetch_redemption_price(env: Env, operator: Address) -> Result<PriceFetch, Error> {
        Self::fetch_price(env, operator)
    }

    /// The deterministic feed keeps explicit admin failure simulation; stale
    /// test data still throws rather than modeling a production source outage.
    pub fn fetch_price(env: Env, operator: Address) -> Result<PriceFetch, Error> {
        operator.require_auth();
        Ok(PriceFetch {
            price: Self::price(env)?,
            new_failure: false,
        })
    }
}
