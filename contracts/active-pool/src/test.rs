#![cfg(test)]

use super::*;
use crate::constants::INSTANCE_TTL_THRESHOLD;
use protocol_shared::troves::{BatchFeePayout, TroveChange, RATE_SCALE};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, Deployer as _, Events as _,
        IssuerFlags, Ledger,
    },
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, Event, IntoVal, MuxedAddress, Symbol,
};

#[contract]
struct MockRole;

const YIELD_SPLIT: i128 = RATE_SCALE / 2;

#[contractimpl]
impl MockRole {
    pub fn deposit(env: Env, pool: Address, from: Address, amount: i128) {
        // Mirrors BorrowerOperations: the user authorizes the root operation,
        // whose tree includes ActivePool and SAC sub-invocations.
        from.require_auth();
        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &pool).deposit(&operator, &from, &amount);
    }

    pub fn withdraw(env: Env, pool: Address, to: Address, amount: i128) {
        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &pool).withdraw(&operator, &to, &amount);
    }

    pub fn set_stability_pool_yield_split(env: Env, pool: Address, value: i128) {
        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &pool).set_stability_pool_yield_split(&operator, &value);
    }

    pub fn mint_agg_interest_for_sp(env: Env, pool: Address) -> i128 {
        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &pool).mint_agg_interest_for_sp(&operator)
    }
}

struct Fixture {
    env: Env,
    pool_id: Address,
    collateral_sac: Address,
    admin: Address,
    roles: PoolRoles,
}

fn stellar_asset(env: &Env) -> Address {
    let asset = env.register_stellar_asset_contract_v2(Address::generate(env));
    asset.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    asset.address()
}

fn ledger_account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn role(env: &Env) -> Address {
    env.register(MockRole, ())
}

fn roles(env: &Env) -> PoolRoles {
    PoolRoles {
        borrower_operations: role(env),
        trove_manager: role(env),
        stability_pool: role(env),
        default_pool: role(env),
        branch_manager: role(env),
        star_usd_controller: role(env),
        interest_router: role(env),
    }
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral_sac = stellar_asset(&env);
    let pool_id = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral_sac,
        ),
    );
    let roles = roles(&env);
    ActivePoolClient::new(&env, &pool_id).bind_roles(&admin, &roles, &YIELD_SPLIT);

    Fixture {
        env,
        pool_id,
        collateral_sac,
        admin,
        roles,
    }
}

fn mint(fixture: &Fixture, to: &Address, amount: i128) {
    fixture.env.mock_all_auths();
    StellarAssetClient::new(&fixture.env, &fixture.collateral_sac).mint(to, &amount);
}

fn deposit(fixture: &Fixture, from: &Address, amount: i128) {
    fixture.env.mock_all_auths();
    MockRoleClient::new(&fixture.env, &fixture.roles.borrower_operations).deposit(
        &fixture.pool_id,
        from,
        &amount,
    );
}

fn debt_change(increase: i128, decrease: i128) -> TroveChange {
    let mut change = TroveChange::zero();
    change.debt_increase = increase;
    change.debt_decrease = decrease;
    change
}

#[test]
fn initializes_empty_pool_and_binds_roles() {
    let fixture = setup();
    let client = ActivePoolClient::new(&fixture.env, &fixture.pool_id);

    assert_eq!(client.admin(), fixture.admin);
    assert_eq!(client.collateral_sac(), fixture.collateral_sac);
    assert_eq!(client.roles(), fixture.roles);
    assert_eq!(client.stability_pool_yield_split(), YIELD_SPLIT);
    assert!(client.roles_bound());
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);
    assert_eq!(client.debt(), 0);
    assert_eq!(
        client.collateral_balance(),
        CollateralBalance {
            accounted: 0,
            actual: 0,
            surplus: 0,
        }
    );
}

#[test]
fn only_bound_stability_pool_can_use_the_no_callback_checkpoint() {
    let fixture = setup();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    assert_eq!(
        pool.try_mint_agg_interest_for_sp(&fixture.roles.borrower_operations),
        Err(Ok(Error::UnauthorizedOperator))
    );

    fixture.env.set_auths(&[]);
    assert_eq!(
        MockRoleClient::new(&fixture.env, &fixture.roles.stability_pool)
            .mint_agg_interest_for_sp(&fixture.pool_id),
        0
    );
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn legacy_mint_pending_interest_selector_forwards_during_rolling_upgrade() {
    let fixture = setup();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);

    assert_eq!(
        pool.mint_pending_interest(&fixture.roles.borrower_operations),
        0
    );
    assert_eq!(
        pool.try_mint_pending_interest(&fixture.roles.default_pool),
        Err(Ok(Error::UnauthorizedOperator))
    );
}

#[test]
fn implements_the_shared_active_pool_interface() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    let receiver = Address::generate(&fixture.env);
    mint(&fixture, &user, 10);
    fixture.env.mock_all_auths();

    let client = protocol_shared::pools::ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    assert_eq!(client.collateral_sac(), fixture.collateral_sac);
    assert!(client.roles_bound());
    client.deposit(&fixture.roles.borrower_operations, &user, &10);
    assert_eq!(client.accounted_collateral(), 10);
    assert_eq!(
        client.account_for_trove_change(&fixture.roles.trove_manager, &debt_change(7, 0), &None,),
        7
    );
    client.withdraw(&fixture.roles.trove_manager, &receiver, &4);
    assert_eq!(client.accounted_collateral(), 6);
    assert_eq!(
        client.account_for_trove_change(&fixture.roles.trove_manager, &debt_change(0, 2), &None,),
        5
    );
}

#[test]
fn constructor_requires_expected_admin_authorization_tree() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral_sac = stellar_asset(&env);
    let admin_registry = protocol_shared::testutils::admin_registry(&env, &admin);
    let pool_id = env.register(ActivePool, (&admin_registry, &collateral_sac));

    assert_eq!(
        env.auths(),
        [(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    pool_id,
                    Symbol::new(&env, "__constructor"),
                    (&admin_registry, &collateral_sac).into_val(&env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
}

#[test]
fn constructor_and_role_binding_emit_typed_events() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral_sac = stellar_asset(&env);
    let pool_id = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral_sac,
        ),
    );
    assert_eq!(
        env.events().all().filter_by_contract(&pool_id),
        [ActivePoolInitialized {
            collateral_sac: collateral_sac.clone(),
            admin: admin.clone(),
        }
        .to_xdr(&env, &pool_id)]
    );

    let roles = roles(&env);
    ActivePoolClient::new(&env, &pool_id).bind_roles(&admin, &roles, &YIELD_SPLIT);
    assert_eq!(
        env.events().all().filter_by_contract(&pool_id),
        [PoolRolesBound {
            roles: roles.clone(),
            stability_pool_yield_split: YIELD_SPLIT,
        }
        .to_xdr(&env, &pool_id)]
    );
}

#[test]
#[should_panic]
fn constructor_rejects_invalid_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let collateral_sac = stellar_asset(&env);
    env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &collateral_sac),
            &collateral_sac,
        ),
    );
}

#[test]
#[should_panic]
fn constructor_rejects_non_sac_collateral() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let non_sac = role(&env);
    env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &non_sac,
        ),
    );
}

#[test]
fn roles_are_bound_once_and_protocol_roles_must_be_distinct_wasm_contracts() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral_sac = stellar_asset(&env);
    let pool_id = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral_sac,
        ),
    );
    let client = ActivePoolClient::new(&env, &pool_id);

    let mut invalid = roles(&env);
    invalid.default_pool = ledger_account(&env);
    assert_eq!(
        client.try_bind_roles(&admin, &invalid, &YIELD_SPLIT),
        Err(Ok(Error::InvalidRole))
    );

    invalid.default_pool = invalid.trove_manager.clone();
    assert_eq!(
        client.try_bind_roles(&admin, &invalid, &YIELD_SPLIT),
        Err(Ok(Error::InvalidRoleConfiguration))
    );

    let valid = roles(&env);
    assert_eq!(
        client.try_bind_roles(&admin, &valid, &(RATE_SCALE + 1)),
        Err(Ok(Error::InvalidRiskParameters))
    );
    client.bind_roles(&admin, &valid, &YIELD_SPLIT);
    assert_eq!(
        client.try_bind_roles(&admin, &roles(&env), &YIELD_SPLIT),
        Err(Ok(Error::RolesAlreadyBound))
    );
}

#[test]
fn branch_manager_atomically_updates_the_cached_yield_split() {
    let fixture = setup();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let new_split = RATE_SCALE / 3;
    fixture.env.set_auths(&[]);

    assert_eq!(
        pool.try_set_stability_pool_yield_split(&fixture.roles.borrower_operations, &new_split,),
        Err(Ok(Error::UnauthorizedOperator))
    );
    MockRoleClient::new(&fixture.env, &fixture.roles.branch_manager)
        .set_stability_pool_yield_split(&fixture.pool_id, &new_split);
    assert_eq!(pool.stability_pool_yield_split(), new_split);
    assert!(fixture.env.auths().is_empty());

    assert!(
        MockRoleClient::new(&fixture.env, &fixture.roles.branch_manager)
            .try_set_stability_pool_yield_split(&fixture.pool_id, &(RATE_SCALE + 1))
            .is_err()
    );
    assert_eq!(pool.stability_pool_yield_split(), new_split);
}

#[test]
fn ledger_account_can_receive_interest_without_becoming_a_pool_authority() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let collateral_sac = stellar_asset(&env);
    let pool_id = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral_sac,
        ),
    );
    let client = ActivePoolClient::new(&env, &pool_id);
    let mut valid = roles(&env);
    let treasury = ledger_account(&env);
    valid.interest_router = treasury.clone();

    client.bind_roles(&admin, &valid, &YIELD_SPLIT);
    assert_eq!(client.roles().interest_router, treasury);

    let second_pool = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral_sac,
        ),
    );
    let mut invalid = roles(&env);
    invalid.interest_router = collateral_sac;
    assert_eq!(
        ActivePoolClient::new(&env, &second_pool).try_bind_roles(&admin, &invalid, &YIELD_SPLIT,),
        Err(Ok(Error::InvalidRole))
    );
}

#[test]
fn only_admin_can_bind_roles_and_operations_require_binding() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let non_admin = ledger_account(&env);
    let collateral_sac = stellar_asset(&env);
    let pool_id = env.register(
        ActivePool,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &collateral_sac,
        ),
    );
    let client = ActivePoolClient::new(&env, &pool_id);
    let valid = roles(&env);

    assert_eq!(
        client.try_bind_roles(&non_admin, &valid, &YIELD_SPLIT),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.try_deposit(&valid.borrower_operations, &admin, &1),
        Err(Ok(Error::RolesNotBound))
    );
    assert_eq!(
        client.try_account_for_trove_change(&valid.trove_manager, &debt_change(1, 0), &None),
        Err(Ok(Error::RolesNotBound))
    );
}

#[test]
fn deposit_and_withdraw_transfer_exact_amounts_and_conserve_collateral() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    let receiver = Address::generate(&fixture.env);
    let token = TokenClient::new(&fixture.env, &fixture.collateral_sac);
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    mint(&fixture, &user, 100);

    deposit(&fixture, &user, 80);
    assert_eq!(token.balance(&user), 20);
    assert_eq!(token.balance(&fixture.pool_id), 80);
    assert_eq!(pool.accounted_collateral(), 80);

    fixture.env.mock_all_auths();
    MockRoleClient::new(&fixture.env, &fixture.roles.borrower_operations).withdraw(
        &fixture.pool_id,
        &receiver,
        &30,
    );
    assert_eq!(token.balance(&receiver), 30);
    assert_eq!(token.balance(&fixture.pool_id), 50);
    assert_eq!(pool.accounted_collateral(), 50);
    assert_eq!(
        token.balance(&user) + token.balance(&receiver) + token.balance(&fixture.pool_id),
        100
    );
}

#[test]
fn deposit_requires_user_authorization_and_records_it() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    mint(&fixture, &user, 10);
    fixture.env.set_auths(&[]);

    let role = MockRoleClient::new(&fixture.env, &fixture.roles.borrower_operations);
    assert!(role.try_deposit(&fixture.pool_id, &user, &10).is_err());
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral_sac).balance(&fixture.pool_id),
        0
    );

    fixture.env.mock_all_auths();
    role.deposit(&fixture.pool_id, &user, &10);
    assert!(fixture
        .env
        .auths()
        .iter()
        .any(|(address, _)| *address == user));
}

#[test]
fn real_nested_role_withdrawal_succeeds_without_auth_mocking() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    let receiver = Address::generate(&fixture.env);
    mint(&fixture, &user, 50);
    deposit(&fixture, &user, 50);
    fixture.env.set_auths(&[]);

    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    assert!(pool
        .try_withdraw(&fixture.roles.trove_manager, &receiver, &20)
        .is_err());

    MockRoleClient::new(&fixture.env, &fixture.roles.trove_manager).withdraw(
        &fixture.pool_id,
        &receiver,
        &20,
    );
    assert_eq!(pool.accounted_collateral(), 30);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral_sac).balance(&receiver),
        20
    );
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn unauthorized_roles_and_non_positive_amounts_are_rejected() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let user = Address::generate(&fixture.env);

    assert_eq!(
        pool.try_withdraw(&fixture.roles.default_pool, &user, &1),
        Err(Ok(Error::UnauthorizedOperator))
    );
    assert_eq!(
        pool.try_deposit(&fixture.roles.stability_pool, &user, &1),
        Err(Ok(Error::UnauthorizedOperator))
    );
    assert_eq!(
        pool.try_account_for_trove_change(
            &fixture.roles.stability_pool,
            &debt_change(1, 0),
            &None,
        ),
        Err(Ok(Error::UnauthorizedOperator))
    );
    assert_eq!(
        pool.try_deposit(&fixture.roles.borrower_operations, &user, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        pool.try_withdraw(&fixture.roles.trove_manager, &user, &-1),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        pool.try_account_for_trove_change(&fixture.roles.trove_manager, &debt_change(1, 1), &None,),
        Err(Ok(Error::InvalidTroveChange))
    );
}

#[test]
fn collateral_and_debt_overdraws_are_rejected_without_state_changes() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let receiver = Address::generate(&fixture.env);

    assert_eq!(
        pool.try_withdraw(&fixture.roles.trove_manager, &receiver, &1),
        Err(Ok(Error::InsufficientAccountedCollateral))
    );
    pool.account_for_trove_change(&fixture.roles.trove_manager, &debt_change(25, 0), &None);
    assert_eq!(
        pool.try_account_for_trove_change(
            &fixture.roles.trove_manager,
            &debt_change(0, 26),
            &None,
        ),
        Err(Ok(Error::InvalidAggregateState))
    );
    assert_eq!(pool.debt(), 25);
    assert_eq!(pool.accounted_collateral(), 0);
}

#[test]
fn debt_accounting_is_checked_and_conserved() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);

    assert_eq!(
        pool.account_for_trove_change(
            &fixture.roles.borrower_operations,
            &debt_change(100, 0),
            &None,
        ),
        100
    );
    assert_eq!(
        pool.account_for_trove_change(&fixture.roles.trove_manager, &debt_change(0, 35), &None,),
        65
    );
    assert_eq!(pool.debt(), 65);
    assert_eq!(
        pool.account_for_trove_change(
            &fixture.roles.branch_manager,
            &debt_change(i128::MAX - 65, 0),
            &None,
        ),
        i128::MAX
    );
    assert_eq!(
        pool.try_account_for_trove_change(
            &fixture.roles.branch_manager,
            &debt_change(1, 0),
            &None,
        ),
        Err(Ok(Error::ArithmeticOverflow))
    );
    assert_eq!(pool.debt(), i128::MAX);
}

#[test]
fn batch_change_requires_exactly_bounded_fee_payouts() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let manager = Address::generate(&fixture.env);
    let mut change = TroveChange::zero();
    change.accrued_batch_management_fee = 2;

    assert_eq!(
        pool.try_account_for_batch_change(
            &fixture.roles.trove_manager,
            &change,
            &soroban_sdk::vec![&fixture.env],
        ),
        Err(Ok(Error::MissingBatchManager))
    );
    assert_eq!(
        pool.try_account_for_batch_change(
            &fixture.roles.trove_manager,
            &change,
            &soroban_sdk::vec![
                &fixture.env,
                BatchFeePayout {
                    manager: manager.clone(),
                    amount: 1,
                },
            ],
        ),
        Err(Ok(Error::MissingBatchManager))
    );
    assert_eq!(
        pool.try_account_for_batch_change(
            &fixture.roles.trove_manager,
            &change,
            &soroban_sdk::vec![
                &fixture.env,
                BatchFeePayout {
                    manager: manager.clone(),
                    amount: 1,
                },
                BatchFeePayout {
                    manager: manager.clone(),
                    amount: 1,
                },
                BatchFeePayout { manager, amount: 1 },
            ],
        ),
        Err(Ok(Error::InvalidTroveChange))
    );
}

#[test]
fn direct_donations_remain_unaccounted_surplus() {
    let fixture = setup();
    let donor = Address::generate(&fixture.env);
    mint(&fixture, &donor, 75);
    fixture.env.mock_all_auths();
    let pool_destination = MuxedAddress::from(fixture.pool_id.clone());
    TokenClient::new(&fixture.env, &fixture.collateral_sac).transfer(
        &donor,
        &pool_destination,
        &25,
    );

    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    assert_eq!(
        pool.collateral_balance(),
        CollateralBalance {
            accounted: 0,
            actual: 25,
            surplus: 25,
        }
    );
    assert_eq!(
        pool.try_withdraw(&fixture.roles.trove_manager, &donor, &1),
        Err(Ok(Error::InsufficientAccountedCollateral))
    );

    deposit(&fixture, &donor, 50);
    assert_eq!(
        pool.collateral_balance(),
        CollateralBalance {
            accounted: 50,
            actual: 75,
            surplus: 25,
        }
    );
}

#[test]
fn raw_balance_shortfall_fails_closed() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    mint(&fixture, &user, 20);
    deposit(&fixture, &user, 20);
    fixture.env.mock_all_auths();

    StellarAssetClient::new(&fixture.env, &fixture.collateral_sac).clawback(&fixture.pool_id, &1);
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    assert_eq!(
        pool.try_collateral_balance(),
        Err(Ok(Error::BalanceInvariantViolation))
    );
    assert_eq!(
        pool.try_pool_totals(),
        Err(Ok(Error::BalanceInvariantViolation))
    );
    assert_eq!(
        pool.try_withdraw(&fixture.roles.trove_manager, &user, &1),
        Err(Ok(Error::BalanceInvariantViolation))
    );
}

#[test]
fn collateral_and_debt_events_report_post_operation_totals() {
    let fixture = setup();
    let user = Address::generate(&fixture.env);
    mint(&fixture, &user, 20);
    deposit(&fixture, &user, 20);
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.pool_id),
        [CollateralDeposited {
            operator: fixture.roles.borrower_operations.clone(),
            from: user.clone(),
            amount: 20,
            accounted_collateral: 20,
        }
        .to_xdr(&fixture.env, &fixture.pool_id)]
    );

    fixture.env.mock_all_auths();
    let pool = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    pool.account_for_trove_change(&fixture.roles.trove_manager, &debt_change(12, 0), &None);
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.pool_id),
        [AggregateDebtUpdated {
            recorded_debt: 12,
            weighted_debt_sum: 0,
        }
        .to_xdr(&fixture.env, &fixture.pool_id)]
    );
}

#[test]
fn explicit_ttl_maintenance_restores_instance_ttl() {
    let fixture = setup();
    let client = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - INSTANCE_TTL_THRESHOLD + 1);
    let before = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.pool_id);

    client.extend_ttl();

    let after = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.pool_id);
    assert!(before < INSTANCE_TTL_THRESHOLD);
    assert!(after > before);
    assert!(after >= max_ttl - 1);
}

#[test]
fn admin_can_propose_and_cancel_upgrade() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);
    let client = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);
    let pending = client.pending_upgrade().unwrap();
    assert_eq!(pending.wasm_hash, wasm_hash);
    assert_eq!(pending.proposed_at, 1_000);
    assert_eq!(client.upgrade_timelock(), 7 * 24 * 60 * 60);

    client.cancel_upgrade(&fixture.admin);
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn upgrade_controls_require_admin_and_nonzero_hash() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let non_admin = Address::generate(&fixture.env);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);
    let zero_hash = BytesN::from_array(&fixture.env, &[0; 32]);

    assert_eq!(
        client.try_propose_upgrade(&non_admin, &wasm_hash),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.try_propose_upgrade(&fixture.admin, &zero_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn upgrade_execution_enforces_exact_hash_and_timelock() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);
    let client = ActivePoolClient::new(&fixture.env, &fixture.pool_id);
    let pending_hash = BytesN::from_array(&fixture.env, &[1; 32]);
    let wrong_hash = BytesN::from_array(&fixture.env, &[2; 32]);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &pending_hash),
        Err(Ok(Error::NoPendingUpgrade))
    );
    client.propose_upgrade(&fixture.admin, &pending_hash);
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wrong_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    fixture
        .env
        .ledger()
        .set_timestamp(1_000 + client.upgrade_timelock() - 1);
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &pending_hash),
        Err(Ok(Error::UpgradeTimelockNotElapsed))
    );
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, pending_hash);
}
