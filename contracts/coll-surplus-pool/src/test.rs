#![cfg(test)]

use super::*;
use crate::{constants::CLAIM_TTL_THRESHOLD, storage::DataKey};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{
        storage::Persistent as _, Address as _, Deployer as _, Events as _, Ledger, MockAuth,
        MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Event, IntoVal,
};

#[contract]
struct MockTroveManager;

#[contractimpl]
impl MockTroveManager {
    pub fn account(env: Env, pool: Address, account: Address, amount: i128) {
        let role = env.current_contract_address();
        CollSurplusPoolClient::new(&env, &pool).account_surplus(&role, &account, &amount);
    }
}

#[contract]
struct MockBorrowerOperations;

#[contractimpl]
impl MockBorrowerOperations {
    pub fn claim(env: Env, pool: Address, account: Address) -> i128 {
        account.require_auth();
        let role = env.current_contract_address();
        CollSurplusPoolClient::new(&env, &pool).claim(&role, &account)
    }

    pub fn claim_without_user_auth(env: Env, pool: Address, account: Address) -> i128 {
        let role = env.current_contract_address();
        CollSurplusPoolClient::new(&env, &pool).claim(&role, &account)
    }
}

#[contract]
struct UnrelatedContract;

struct Fixture {
    env: Env,
    pool: Address,
    admin: Address,
    collateral: Address,
    trove_manager: Address,
    borrower_operations: Address,
    branch_manager: Address,
}

fn ledger_account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn user_address(env: &Env) -> Address {
    Address::generate(env)
}

fn register_pool(env: &Env, admin: &Address, collateral: &Address) -> Address {
    env.register(
        CollSurplusPool,
        (
            &protocol_shared::testutils::admin_registry(env, admin),
            collateral,
        ),
    )
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let trove_manager = env.register(MockTroveManager, ());
    let borrower_operations = env.register(MockBorrowerOperations, ());
    let branch_manager = env.register(UnrelatedContract, ());
    let pool = register_pool(&env, &admin, &collateral);
    CollSurplusPoolClient::new(&env, &pool).bind_roles(
        &admin,
        &trove_manager,
        &borrower_operations,
        &branch_manager,
    );
    env.set_auths(&[]);

    Fixture {
        env,
        pool,
        admin,
        collateral,
        trove_manager,
        borrower_operations,
        branch_manager,
    }
}

fn mint_to_pool(fixture: &Fixture, amount: i128) {
    fixture.env.mock_all_auths();
    StellarAssetClient::new(&fixture.env, &fixture.collateral).mint(&fixture.pool, &amount);
    fixture.env.set_auths(&[]);
}

fn account(fixture: &Fixture, user: &Address, amount: i128) {
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).account(
        &fixture.pool,
        user,
        &amount,
    );
}

fn claim_with_user_auth(fixture: &Fixture, user: &Address) -> i128 {
    let pool_args = (&fixture.borrower_operations, user).into_val(&fixture.env);
    let pool_invoke = MockAuthInvoke {
        contract: &fixture.pool,
        fn_name: "claim",
        args: pool_args,
        sub_invokes: &[],
    };
    let pool_invokes = [pool_invoke];
    let borrower_operations_invoke = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "claim",
        args: (&fixture.pool, user).into_val(&fixture.env),
        sub_invokes: &pool_invokes,
    };
    let auths = [MockAuth {
        address: user,
        invoke: &borrower_operations_invoke,
    }];

    MockBorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .mock_auths(&auths)
        .claim(&fixture.pool, user)
}

#[test]
fn initializes_then_binds_roles_once() {
    let fixture = setup();
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);

    assert_eq!(client.admin(), fixture.admin);
    assert_eq!(client.collateral(), fixture.collateral);
    assert_eq!(client.trove_manager(), fixture.trove_manager);
    assert_eq!(client.borrower_operations(), fixture.borrower_operations);
    assert!(client.roles_bound());
    assert_eq!(client.total_accounted(), 0);
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);
    assert_eq!(client.upgrade_timelock(), 7 * 24 * 60 * 60);
}

#[test]
fn implements_the_shared_coll_surplus_pool_interface() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    mint_to_pool(&fixture, 8);
    fixture.env.mock_all_auths();

    let client = protocol_shared::pools::CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    assert_eq!(client.collateral(), fixture.collateral);
    assert!(client.roles_bound());
    client.account_surplus(&fixture.trove_manager, &user, &8);
    assert_eq!(client.claimable(&user), 8);
    assert_eq!(client.total_accounted(), 8);
    assert_eq!(client.claim(&fixture.borrower_operations, &user), 8);
    assert_eq!(client.total_accounted(), 0);
}

#[test]
fn economic_entrypoints_are_disabled_before_role_binding() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let role = env.register(MockTroveManager, ());
    let user = user_address(&env);
    let pool = register_pool(&env, &admin, &collateral);
    let client = CollSurplusPoolClient::new(&env, &pool);

    assert_eq!(client.try_trove_manager(), Err(Ok(Error::RolesNotBound)));
    assert_eq!(
        client.try_account_surplus(&role, &user, &1),
        Err(Ok(Error::RolesNotBound))
    );
}

#[test]
fn constructor_requires_admin_auth_and_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let pool = register_pool(&env, &admin, &collateral);

    assert_eq!(env.auths().len(), 1);
    assert_eq!(
        env.events().all().filter_by_contract(&pool),
        [PoolInitialized {
            collateral,
            admin,
            storage_version: STORAGE_VERSION,
        }
        .to_xdr(&env, &pool)]
    );
}

#[test]
#[should_panic]
fn constructor_rejects_invalid_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    register_pool(&env, &collateral, &collateral);
}

#[test]
#[should_panic]
fn constructor_rejects_non_sac_collateral() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let unrelated = env.register(UnrelatedContract, ());
    register_pool(&env, &admin, &unrelated);
}

#[test]
fn role_binding_validates_authority_contracts_and_is_permanent() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    let replacement = fixture.env.register(UnrelatedContract, ());

    assert_eq!(
        client.try_bind_roles(
            &fixture.admin,
            &replacement,
            &fixture.borrower_operations,
            &fixture.branch_manager,
        ),
        Err(Ok(Error::RolesAlreadyBound))
    );

    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let pool = register_pool(&env, &admin, &collateral);
    let account = ledger_account(&env);
    let wasm = env.register(UnrelatedContract, ());
    let branch = env.register(UnrelatedContract, ());
    let unbound = CollSurplusPoolClient::new(&env, &pool);
    assert_eq!(
        unbound.try_bind_roles(&admin, &account, &wasm, &branch),
        Err(Ok(Error::InvalidTroveManager))
    );
    assert_eq!(
        unbound.try_bind_roles(&admin, &wasm, &account, &branch),
        Err(Ok(Error::InvalidBorrowerOperations))
    );
    assert_eq!(
        unbound.try_bind_roles(&admin, &wasm, &wasm, &branch),
        Err(Ok(Error::InvalidRoleConfiguration))
    );
}

#[test]
fn non_admin_cannot_bind_roles() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let non_admin = ledger_account(&env);
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let pool = register_pool(&env, &admin, &collateral);
    let tm = env.register(MockTroveManager, ());
    let bo = env.register(MockBorrowerOperations, ());
    let bm = env.register(UnrelatedContract, ());

    assert_eq!(
        CollSurplusPoolClient::new(&env, &pool).try_bind_roles(&non_admin, &tm, &bo, &bm),
        Err(Ok(Error::NotAdmin))
    );
}

#[test]
fn real_trove_manager_invocation_accounts_prefunded_surplus_without_auth_mocking() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    mint_to_pool(&fixture, 50);

    // `set_auths(&[])` is active. The configured Wasm contract authenticates
    // itself through a real nested invocation rather than `mock_all_auths`.
    account(&fixture, &user, 50);

    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    assert_eq!(client.claimable(&user), 50);
    assert_eq!(client.total_accounted(), 50);
    assert_eq!(client.actual_balance(), 50);
}

#[test]
fn rejects_wrong_role_invalid_amount_and_unfunded_surplus() {
    let fixture = setup();
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    let user = user_address(&fixture.env);
    let wrong_role = fixture.env.register(UnrelatedContract, ());
    fixture.env.mock_all_auths();

    assert_eq!(
        client.try_account_surplus(&wrong_role, &user, &1),
        Err(Ok(Error::NotSurplusOperator))
    );
    assert_eq!(
        client.try_account_surplus(&fixture.trove_manager, &user, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        client.try_account_surplus(&fixture.trove_manager, &user, &10),
        Err(Ok(Error::InsufficientCollateral))
    );
    assert_eq!(client.claimable(&user), 0);
    assert_eq!(client.total_accounted(), 0);
}

#[test]
fn donation_is_not_claimable_and_does_not_block_funded_accounting() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    mint_to_pool(&fixture, 7);
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);

    assert_eq!(client.claimable(&user), 0);
    assert_eq!(
        client.reconciliation(),
        Reconciliation {
            total_accounted: 0,
            actual_balance: 7,
            unaccounted_balance: 7,
            solvent: true,
        }
    );

    mint_to_pool(&fixture, 10);
    account(&fixture, &user, 10);
    assert_eq!(claim_with_user_auth(&fixture, &user), 10);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&user),
        10
    );
    assert_eq!(client.actual_balance(), 7);
    assert_eq!(client.total_accounted(), 0);
    assert_eq!(client.reconciliation().unaccounted_balance, 7);
}

#[test]
fn multiple_accounts_conserve_accounting_and_sac_balances() {
    let fixture = setup();
    let alice = user_address(&fixture.env);
    let bob = user_address(&fixture.env);
    mint_to_pool(&fixture, 40);
    account(&fixture, &alice, 40);
    mint_to_pool(&fixture, 60);
    account(&fixture, &bob, 60);
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);

    assert_eq!(client.claimable(&alice) + client.claimable(&bob), 100);
    assert_eq!(client.total_accounted(), 100);
    assert_eq!(client.actual_balance(), 100);
    assert_eq!(claim_with_user_auth(&fixture, &alice), 40);
    assert_eq!(client.claimable(&alice), 0);
    assert_eq!(client.claimable(&bob), 60);
    assert_eq!(client.total_accounted(), 60);
    assert_eq!(client.actual_balance(), 60);
}

#[test]
fn claim_requires_beneficiary_auth_and_cannot_redirect() {
    let fixture = setup();
    let alice = user_address(&fixture.env);
    let attacker = user_address(&fixture.env);
    mint_to_pool(&fixture, 25);
    account(&fixture, &alice, 25);

    let unauthenticated =
        MockBorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
            .try_claim_without_user_auth(&fixture.pool, &alice);
    assert!(unauthenticated.is_err());

    assert_eq!(claim_with_user_auth(&fixture, &alice), 25);
    let token = TokenClient::new(&fixture.env, &fixture.collateral);
    assert_eq!(token.balance(&alice), 25);
    assert_eq!(token.balance(&attacker), 0);
}

#[test]
fn claim_rejects_wrong_role_and_double_claim() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    mint_to_pool(&fixture, 12);
    account(&fixture, &user, 12);
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    fixture.env.mock_all_auths();

    assert_eq!(
        client.try_claim(&fixture.trove_manager, &user),
        Err(Ok(Error::NotBorrowerOperations))
    );
    assert_eq!(client.claim(&fixture.borrower_operations, &user), 12);
    assert_eq!(
        client.try_claim(&fixture.borrower_operations, &user),
        Err(Ok(Error::NoCollateralToClaim))
    );
}

#[test]
fn checked_addition_rejects_overflow_without_mutation() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    fixture.env.as_contract(&fixture.pool, || {
        crate::storage::set_claimable(&fixture.env, &user, i128::MAX);
        crate::storage::set_total_accounted(&fixture.env, i128::MAX);
    });
    fixture.env.mock_all_auths();
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);

    assert_eq!(
        client.try_account_surplus(&fixture.trove_manager, &user, &1),
        Err(Ok(Error::ArithmeticOverflow))
    );
    assert_eq!(client.claimable(&user), i128::MAX);
}

#[test]
fn accounting_and_claim_events_are_typed_and_exact() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    mint_to_pool(&fixture, 9);
    account(&fixture, &user, 9);
    assert_eq!(
        fixture.env.events().all().filter_by_contract(&fixture.pool),
        [SurplusAccounted {
            account: user.clone(),
            amount: 9,
            claimable: 9,
            total_accounted: 9,
        }
        .to_xdr(&fixture.env, &fixture.pool)]
    );

    fixture.env.mock_all_auths();
    CollSurplusPoolClient::new(&fixture.env, &fixture.pool)
        .claim(&fixture.borrower_operations, &user);
    let events = fixture.env.events().all().filter_by_contract(&fixture.pool);

    assert_eq!(
        events,
        [CollateralClaimed {
            account: user,
            amount: 9,
            total_accounted: 0,
        }
        .to_xdr(&fixture.env, &fixture.pool)]
    );
}

#[test]
fn explicit_ttl_maintenance_extends_instance_and_claim_entries() {
    let fixture = setup();
    let user = user_address(&fixture.env);
    mint_to_pool(&fixture, 5);
    account(&fixture, &user, 5);
    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - CLAIM_TTL_THRESHOLD + 1);

    let before_instance = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.pool);
    let before_claim = fixture.env.as_contract(&fixture.pool, || {
        fixture
            .env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Claimable(user.clone()))
    });
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    client.extend_ttl();
    client.extend_claim_ttl(&user);
    let after_instance = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.pool);
    let after_claim = fixture.env.as_contract(&fixture.pool, || {
        fixture
            .env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Claimable(user.clone()))
    });

    assert!(after_instance > before_instance);
    assert!(after_claim > before_claim);
    assert_eq!(
        client.try_extend_claim_ttl(&user_address(&fixture.env)),
        Err(Ok(Error::ClaimEntryNotFound))
    );
}

#[test]
fn upgrade_proposal_is_admin_only_validated_and_cancelable() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    let hash = BytesN::from_array(&fixture.env, &[7; 32]);
    let zero = BytesN::from_array(&fixture.env, &[0; 32]);
    let non_admin = ledger_account(&fixture.env);

    assert_eq!(
        client.try_propose_upgrade(&non_admin, &hash),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.try_propose_upgrade(&fixture.admin, &zero),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    client.propose_upgrade(&fixture.admin, &hash);
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, hash);
    client.cancel_upgrade(&fixture.admin);
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn upgrade_execution_enforces_hash_and_seven_day_timelock() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(2_000);
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    let hash = BytesN::from_array(&fixture.env, &[3; 32]);
    let wrong_hash = BytesN::from_array(&fixture.env, &[4; 32]);
    client.propose_upgrade(&fixture.admin, &hash);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wrong_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &hash),
        Err(Ok(Error::UpgradeTimelockNotElapsed))
    );
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, hash);
}

#[test]
fn upgrade_deadline_overflow_fails_closed() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = CollSurplusPoolClient::new(&fixture.env, &fixture.pool);
    let hash = BytesN::from_array(&fixture.env, &[5; 32]);
    fixture
        .env
        .ledger()
        .set_timestamp(u64::MAX - client.upgrade_timelock() + 1);
    client.propose_upgrade(&fixture.admin, &hash);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &hash),
        Err(Ok(Error::UpgradeArithmeticOverflow))
    );
}
