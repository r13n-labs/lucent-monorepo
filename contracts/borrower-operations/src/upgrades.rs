use protocol_shared::upgradeable::{self, PendingUpgrade};
use soroban_sdk::{contractimpl, Address, BytesN, Env};

use crate::{
    error::Error, storage, BorrowerOperations, BorrowerOperationsArgs, BorrowerOperationsClient,
};

fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    if storage::admin(env)? != *admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

#[contractimpl]
impl BorrowerOperations {
    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::execute_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        upgradeable::pending_upgrade(&env)
    }

    pub fn upgrade_timelock() -> u64 {
        upgradeable::upgrade_timelock()
    }
}

#[cfg(test)]
mod upgrade_unit_tests {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::StellarAssetClient,
        Address, BytesN, Env,
    };

    fn ledger_account(env: &Env) -> Address {
        env.register_stellar_asset_contract_v2(Address::generate(env))
            .issuer()
            .address()
    }

    fn setup_client() -> (Env, Address, BorrowerOperationsClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = ledger_account(&env);
        let collateral = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let star_usd = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let id = env.register(
            BorrowerOperations,
            (
                &protocol_shared::testutils::admin_registry(&env, &admin),
                &collateral,
                &star_usd,
            ),
        );
        let client = BorrowerOperationsClient::new(&env, &id);
        let _ = StellarAssetClient::new(&env, &collateral);
        let _ = StellarAssetClient::new(&env, &star_usd);
        (env, admin, client)
    }

    #[test]
    fn upgrade_proposal_is_admin_only_validated_and_cancelable() {
        let (env, admin, client) = setup_client();
        env.ledger().set_timestamp(1_000);
        let hash = BytesN::from_array(&env, &[7; 32]);
        let zero = BytesN::from_array(&env, &[0; 32]);
        let non_admin = Address::generate(&env);

        assert_eq!(
            client.try_propose_upgrade(&non_admin, &hash),
            Err(Ok(Error::NotAdmin))
        );
        assert_eq!(
            client.try_propose_upgrade(&admin, &zero),
            Err(Ok(Error::InvalidUpgradeWasmHash))
        );
        client.propose_upgrade(&admin, &hash);
        assert_eq!(client.pending_upgrade().unwrap().wasm_hash, hash);
        client.cancel_upgrade(&admin);
        assert_eq!(client.pending_upgrade(), None);
    }

    #[test]
    fn upgrade_execution_enforces_hash_and_seven_day_timelock() {
        let (env, admin, client) = setup_client();
        env.ledger().set_timestamp(2_000);
        let hash = BytesN::from_array(&env, &[3; 32]);
        let wrong = BytesN::from_array(&env, &[4; 32]);
        client.propose_upgrade(&admin, &hash);
        assert_eq!(
            client.try_execute_upgrade(&admin, &wrong),
            Err(Ok(Error::InvalidUpgradeWasmHash))
        );
        assert_eq!(
            client.try_execute_upgrade(&admin, &hash),
            Err(Ok(Error::UpgradeTimelockNotElapsed))
        );
    }

    #[test]
    fn upgrade_deadline_overflow_fails_closed() {
        let (env, admin, client) = setup_client();
        let hash = BytesN::from_array(&env, &[5; 32]);
        env.ledger()
            .set_timestamp(u64::MAX - client.upgrade_timelock() + 1);
        client.propose_upgrade(&admin, &hash);
        assert_eq!(
            client.try_execute_upgrade(&admin, &hash),
            Err(Ok(Error::UpgradeArithmeticOverflow))
        );
    }
}
