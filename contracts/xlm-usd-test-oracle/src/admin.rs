use protocol_shared::price_feed::{PriceData, PriceFeedFailureShutdownClient};
use soroban_sdk::{contractimpl, Address, Env, Executable};

use crate::{
    auth, constants,
    events::{PriceFeedFailureReported, PriceUpdated},
    storage, ttl, Error, XlmUsdTestOracle, XlmUsdTestOracleArgs, XlmUsdTestOracleClient,
};

#[contractimpl]
impl XlmUsdTestOracle {
    pub fn set_price(env: Env, admin: Address, new_price: i128) -> Result<PriceData, Error> {
        auth::require_admin(&env, &admin)?;
        if !constants::is_valid_price(new_price) {
            return Err(Error::InvalidPrice);
        }

        let updated_at = env.ledger().timestamp();
        storage::set_price(&env, new_price, updated_at);
        let price = PriceData {
            price: new_price,
            updated_at,
        };
        PriceUpdated {
            price: new_price,
            updated_at,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(price)
    }

    /// Testnet-only simulation of a terminal oracle failure. The admin models
    /// the production adapter's internal failure decision; BranchManager still
    /// authenticates this oracle contract through Soroban's contract-invoker
    /// authorization.
    pub fn simulate_failure(
        env: Env,
        admin: Address,
        branch_manager: Address,
    ) -> Result<u64, Error> {
        auth::require_admin(&env, &admin)?;
        if !matches!(branch_manager.executable(), Some(Executable::Wasm(_))) {
            return Err(Error::InvalidBranchManager);
        }

        let oracle = env.current_contract_address();
        let last_good_price = storage::freeze_price(&env)?.price;
        let shutdown_at = PriceFeedFailureShutdownClient::new(&env, &branch_manager)
            .shutdown_from_price_feed_failure(&oracle, &last_good_price);
        PriceFeedFailureReported {
            branch_manager,
            shutdown_at,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(shutdown_at)
    }
}
