#![cfg(test)]

use super::*;
use crate::constants::INSTANCE_TTL_THRESHOLD;
use active_pool::{ActivePool, ActivePoolClient, PoolRoles};
use protocol_shared::{pools::DefaultPoolClient as SharedDefaultPoolClient, troves::RATE_SCALE};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Deployer as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, MuxedAddress,
};

#[contract]
struct MockRole;

#[contractimpl]
impl MockRole {
    pub fn deposit(env: Env, active_pool: Address, from: Address, amount: i128) {
        from.require_auth();
        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &active_pool).deposit(&operator, &from, &amount);
    }
}

#[contract]
struct MockTroveManager;

#[contractimpl]
impl MockTroveManager {
    pub fn send_active_to_default(env: Env, active_pool: Address, amount: i128) {
        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &active_pool).send_to_default_pool(&operator, &amount);
    }

    pub fn send_default_to_active(env: Env, default_pool: Address, amount: i128) {
        let operator = env.current_contract_address();
        DefaultPoolClient::new(&env, &default_pool).send_to_active_pool(&operator, &amount);
    }

    pub fn increase_debt(env: Env, default_pool: Address, amount: i128) -> i128 {
        let operator = env.current_contract_address();
        DefaultPoolClient::new(&env, &default_pool).increase_debt(&operator, &amount)
    }

    pub fn decrease_debt(env: Env, default_pool: Address, amount: i128) -> i128 {
        let operator = env.current_contract_address();
        DefaultPoolClient::new(&env, &default_pool).decrease_debt(&operator, &amount)
    }
}

struct Fixture {
    env: Env,
    admin: Address,
    collateral: Address,
    active_pool: Address,
    default_pool: Address,
    borrower_operations: Address,
    trove_manager: Address,
}

fn account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn wasm_role(env: &Env) -> Address {
    env.register(MockRole, ())
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let collateral = asset.address();
    let default_pool = env.register(
        DefaultPool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral,
        ),
    );
    let active_pool = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral,
        ),
    );
    let borrower_operations = wasm_role(&env);
    let trove_manager = env.register(MockTroveManager, ());
    let roles = PoolRoles {
        borrower_operations: borrower_operations.clone(),
        trove_manager: trove_manager.clone(),
        stability_pool: wasm_role(&env),
        default_pool: default_pool.clone(),
        branch_manager: wasm_role(&env),
        star_usd_controller: wasm_role(&env),
        interest_router: wasm_role(&env),
    };
    ActivePoolClient::new(&env, &active_pool).bind_roles(&admin, &roles, &(RATE_SCALE / 2));
    DefaultPoolClient::new(&env, &default_pool).bind_roles(&admin, &active_pool, &trove_manager);
    env.set_auths(&[]);

    Fixture {
        env,
        admin,
        collateral,
        active_pool,
        default_pool,
        borrower_operations,
        trove_manager,
    }
}

fn mint(fixture: &Fixture, to: &Address, amount: i128) {
    fixture.env.mock_all_auths();
    StellarAssetClient::new(&fixture.env, &fixture.collateral).mint(to, &amount);
    fixture.env.set_auths(&[]);
}

fn deposit_active(fixture: &Fixture, from: &Address, amount: i128) {
    fixture.env.mock_all_auths();
    MockRoleClient::new(&fixture.env, &fixture.borrower_operations).deposit(
        &fixture.active_pool,
        from,
        &amount,
    );
    fixture.env.set_auths(&[]);
}

#[test]
fn initializes_and_binds_verified_active_pool_relationship() {
    let fixture = setup();
    let client = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    assert_eq!(client.admin(), fixture.admin);
    assert_eq!(client.collateral_sac(), fixture.collateral);
    assert_eq!(client.active_pool(), fixture.active_pool);
    assert_eq!(client.trove_manager(), fixture.trove_manager);
    assert!(client.roles_bound());
    assert_eq!(client.accounted_collateral(), 0);
    assert_eq!(client.debt(), 0);
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);
}

#[test]
#[should_panic]
fn constructor_rejects_non_sac_collateral() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let non_sac = wasm_role(&env);
    env.register(
        DefaultPool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &non_sac,
        ),
    );
}

#[test]
fn binding_rejects_invalid_configuration() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let collateral = asset.address();
    let default_pool = env.register(
        DefaultPool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral,
        ),
    );
    let unrelated = wasm_role(&env);
    let trove_manager = env.register(MockTroveManager, ());
    let client = DefaultPoolClient::new(&env, &default_pool);
    assert_eq!(
        client.try_bind_roles(&admin, &unrelated, &trove_manager),
        Err(Ok(Error::InvalidActivePool))
    );
}

#[test]
fn active_and_default_pool_move_collateral_atomically() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    mint(&fixture, &user, 100);
    deposit_active(&fixture, &user, 100);

    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .send_active_to_default(&fixture.active_pool, &40);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let default = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    assert_eq!(active.accounted_collateral(), 60);
    assert_eq!(default.accounted_collateral(), 40);

    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .send_default_to_active(&fixture.default_pool, &15);
    assert_eq!(active.accounted_collateral(), 75);
    assert_eq!(default.accounted_collateral(), 25);
    let token = TokenClient::new(&fixture.env, &fixture.collateral);
    assert_eq!(token.balance(&fixture.active_pool), 75);
    assert_eq!(token.balance(&fixture.default_pool), 25);
}

#[test]
fn direct_role_impersonation_fails_without_auth() {
    let fixture = setup();
    let client = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    assert!(client
        .try_increase_debt(&fixture.trove_manager, &1)
        .is_err());
    assert!(client
        .try_send_to_active_pool(&fixture.trove_manager, &1)
        .is_err());
}

#[test]
fn debt_accounting_is_role_gated_checked_and_nonnegative() {
    let fixture = setup();
    let trove = MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    assert_eq!(trove.increase_debt(&fixture.default_pool, &70), 70);
    assert_eq!(trove.decrease_debt(&fixture.default_pool, &20), 50);
    assert!(trove.try_decrease_debt(&fixture.default_pool, &51).is_err());
    assert_eq!(
        DefaultPoolClient::new(&fixture.env, &fixture.default_pool).debt(),
        50
    );
}

#[test]
fn unfunded_accounting_and_nonpositive_amounts_fail() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    assert_eq!(
        client.try_receive_collateral(&fixture.active_pool, &1),
        Err(Ok(Error::TokenBalanceMismatch))
    );
    assert_eq!(
        client.try_increase_debt(&fixture.trove_manager, &0),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn donations_stay_unaccounted_and_do_not_block_transfers() {
    let fixture = setup();
    let donor = Address::generate(&fixture.env);
    mint(&fixture, &donor, 30);
    fixture.env.mock_all_auths();
    TokenClient::new(&fixture.env, &fixture.collateral).transfer(
        &donor,
        MuxedAddress::from(fixture.default_pool.clone()),
        &30,
    );
    let client = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    assert_eq!(
        client.reconciliation(),
        Reconciliation {
            accounted: 0,
            actual: 30,
            unaccounted: 30,
            solvent: true,
        }
    );
}

#[test]
fn shared_interface_matches_default_pool_abi() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = SharedDefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    assert_eq!(client.collateral_sac(), fixture.collateral);
    assert_eq!(client.active_pool(), fixture.active_pool);
    assert_eq!(client.trove_manager(), fixture.trove_manager);
    assert_eq!(client.increase_debt(&fixture.trove_manager, &9), 9);
    assert_eq!(client.decrease_debt(&fixture.trove_manager, &4), 5);
}

#[test]
fn ttl_and_upgrade_controls_are_available() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - INSTANCE_TTL_THRESHOLD + 1);
    let before = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.default_pool);
    client.extend_ttl();
    assert!(
        fixture
            .env
            .deployer()
            .get_contract_instance_ttl(&fixture.default_pool)
            > before
    );

    fixture.env.ledger().set_timestamp(1_000);
    let hash = BytesN::from_array(&fixture.env, &[7; 32]);
    client.propose_upgrade(&fixture.admin, &hash);
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, hash);
    assert_eq!(client.upgrade_timelock(), 7 * 24 * 60 * 60);
    client.cancel_upgrade(&fixture.admin);
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn raw_balance_shortfall_fails_closed() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    mint(&fixture, &user, 10);
    deposit_active(&fixture, &user, 10);
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .send_active_to_default(&fixture.active_pool, &10);
    let sink = Address::generate(&fixture.env);
    fixture.env.as_contract(&fixture.default_pool, || {
        TokenClient::new(&fixture.env, &fixture.collateral).transfer(
            &fixture.default_pool,
            MuxedAddress::from(sink),
            &1,
        );
    });
    assert!(
        !DefaultPoolClient::new(&fixture.env, &fixture.default_pool)
            .reconciliation()
            .solvent
    );
}
