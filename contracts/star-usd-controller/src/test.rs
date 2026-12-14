#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger, MockAuth, MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    BytesN, IntoVal, MuxedAddress, Symbol,
};

#[contracttype]
#[derive(Clone)]
enum RoleKey {
    LucentAdmin,
    StarUSD,
    BorrowerOperations(Address),
    ActivePool(Address),
    TroveManager(Address),
    StabilityPool(Address),
    BranchManager(Address),
}

#[contract]
struct MockCollateralRegistry;

#[contractimpl]
impl MockCollateralRegistry {
    pub fn matches_components(_trove_manager: Address, _borrower_operations: Address) -> bool {
        true
    }

    pub fn matches_ownership_components(
        _borrower_operations: Address,
        _trove_nft: Address,
    ) -> bool {
        true
    }

    pub fn set_lucent_admin(env: Env, admin: Address) {
        env.storage().instance().set(&RoleKey::LucentAdmin, &admin);
    }

    pub fn lucent_admin(env: Env) -> Address {
        env.storage().instance().get(&RoleKey::LucentAdmin).unwrap()
    }

    pub fn set_star_usd(env: Env, star_usd: Address) {
        env.storage().instance().set(&RoleKey::StarUSD, &star_usd);
    }

    pub fn star_usd(env: Env) -> Address {
        env.storage().instance().get(&RoleKey::StarUSD).unwrap()
    }

    pub fn set_borrower_operations(env: Env, operator: Address, enabled: bool) {
        env.storage()
            .instance()
            .set(&RoleKey::BorrowerOperations(operator), &enabled);
    }

    pub fn set_active_pool(env: Env, operator: Address, enabled: bool) {
        env.storage()
            .instance()
            .set(&RoleKey::ActivePool(operator), &enabled);
    }

    pub fn set_trove_manager(env: Env, operator: Address, enabled: bool) {
        env.storage()
            .instance()
            .set(&RoleKey::TroveManager(operator), &enabled);
    }

    pub fn set_stability_pool(env: Env, operator: Address, enabled: bool) {
        env.storage()
            .instance()
            .set(&RoleKey::StabilityPool(operator), &enabled);
    }

    pub fn set_branch_manager(env: Env, operator: Address, enabled: bool) {
        env.storage()
            .instance()
            .set(&RoleKey::BranchManager(operator), &enabled);
    }

    pub fn is_borrower_operations(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .get(&RoleKey::BorrowerOperations(operator))
            .unwrap_or(false)
    }

    pub fn is_active_pool(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .get(&RoleKey::ActivePool(operator))
            .unwrap_or(false)
    }

    pub fn is_trove_manager(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .get(&RoleKey::TroveManager(operator))
            .unwrap_or(false)
    }

    pub fn is_stability_pool(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .get(&RoleKey::StabilityPool(operator))
            .unwrap_or(false)
    }

    pub fn is_branch_manager(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .get(&RoleKey::BranchManager(operator))
            .unwrap_or(false)
    }

    pub fn is_registered_borrower_ops(env: Env, operator: Address) -> bool {
        Self::is_borrower_operations(env, operator)
    }

    pub fn is_registered_trove_manager(env: Env, operator: Address) -> bool {
        Self::is_trove_manager(env, operator)
    }

    pub fn is_registered_stability_pool(env: Env, operator: Address) -> bool {
        Self::is_stability_pool(env, operator)
    }

    pub fn is_registered_branch_manager(env: Env, operator: Address) -> bool {
        Self::is_branch_manager(env, operator)
    }

    pub fn register_controller_operators(
        env: Env,
        controller: Address,
        operators: StarUsdBranchOperators,
    ) {
        let registry = env.current_contract_address();
        StarUSDControllerClient::new(&env, &controller)
            .register_branch_operators(&registry, &operators);
    }
}

#[contract]
struct MockUnrelatedContract;

#[contractimpl]
impl MockUnrelatedContract {
    pub fn ping() -> bool {
        true
    }
}

#[contract]
struct MockControllerAdmin;

#[contractimpl]
impl MockControllerAdmin {
    pub fn bind_registry(env: Env, controller: Address, registry: Address) {
        let admin = env.current_contract_address();
        StarUSDControllerClient::new(&env, &controller).set_collateral_registry(&admin, &registry);
    }
}

struct Fixture {
    env: Env,
    controller_id: Address,
    sac_id: Address,
    registry_id: Address,
    admin: Address,
}

fn ledger_account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();

    let admin = ledger_account(&env);
    let sac_initial_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(sac_initial_admin);
    let sac_id = sac.address();

    let controller_id = env.register(StarUSDController, (&admin, &sac_id));

    let sac_admin = StellarAssetClient::new(&env, &sac_id);
    sac_admin.set_admin(&controller_id);

    let registry_id = env.register(MockCollateralRegistry, ());
    let registry = MockCollateralRegistryClient::new(&env, &registry_id);
    registry.set_lucent_admin(&admin);
    registry.set_star_usd(&sac_id);

    let controller = StarUSDControllerClient::new(&env, &controller_id);
    controller.set_collateral_registry(&admin, &registry_id);

    env.set_auths(&[]);

    Fixture {
        env,
        controller_id,
        sac_id,
        registry_id,
        admin,
    }
}

fn wasm_operator(env: &Env) -> Address {
    env.register(MockUnrelatedContract, ())
}

fn authorize_mock_branch(fixture: &Fixture, borrower_operations: &Address, active_pool: &Address) {
    let operators = StarUsdBranchOperators {
        borrower_operations: borrower_operations.clone(),
        active_pool: active_pool.clone(),
        trove_manager: wasm_operator(&fixture.env),
        stability_pool: wasm_operator(&fixture.env),
        branch_manager: wasm_operator(&fixture.env),
    };
    MockCollateralRegistryClient::new(&fixture.env, &fixture.registry_id)
        .register_controller_operators(&fixture.controller_id, &operators);
}

fn mint_with_auth(
    client: &StarUSDControllerClient,
    operator: &Address,
    controller_id: &Address,
    to: &Address,
    amount: i128,
) {
    let args = (operator, to, amount).into_val(&client.env);
    let invoke = MockAuthInvoke {
        contract: controller_id,
        fn_name: "mint",
        args,
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: operator,
        invoke: &invoke,
    }];

    client.mock_auths(&auths).mint(operator, to, &amount);
}

#[test]
fn initializes_and_binds_registry() {
    let fixture = setup();
    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);

    assert_eq!(client.admin(), fixture.admin);
    assert_eq!(client.sac(), fixture.sac_id);
    assert_eq!(client.collateral_registry(), fixture.registry_id);
    assert_eq!(client.version(), 1);
    assert_eq!(client.storage_version(), 1);
    assert_eq!(client.upgrade_timelock(), 7 * 24 * 60 * 60);
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn constructor_requires_expected_admin_authorization_tree() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let sac_id = sac.address();
    let controller_id = env.register(StarUSDController, (&admin, &sac_id));

    assert_eq!(
        env.auths(),
        [(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    controller_id,
                    Symbol::new(&env, "__constructor"),
                    (&admin, &sac_id).into_val(&env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
}

#[test]
#[should_panic]
fn constructor_rejects_non_sac_token() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let non_sac = Address::generate(&env);

    env.register(StarUSDController, (&admin, &non_sac));
}

#[test]
#[should_panic]
fn constructor_rejects_nonexistent_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let nonexistent_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));

    env.register(StarUSDController, (&nonexistent_admin, &sac.address()));
}

#[test]
fn binding_rejects_unverified_registry_relationships() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = ledger_account(&env);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let sac_id = sac.address();
    let controller_id = env.register(StarUSDController, (&admin, &sac_id));
    let controller = StarUSDControllerClient::new(&env, &controller_id);
    StellarAssetClient::new(&env, &sac_id).set_admin(&controller_id);

    let account = Address::generate(&env);
    assert_eq!(
        controller.try_set_collateral_registry(&admin, &account),
        Err(Ok(Error::InvalidCollateralRegistry))
    );
    assert_eq!(
        controller.try_set_collateral_registry(&admin, &controller_id),
        Err(Ok(Error::InvalidCollateralRegistry))
    );

    let unrelated = env.register(MockUnrelatedContract, ());
    assert_eq!(
        controller.try_set_collateral_registry(&admin, &unrelated),
        Err(Ok(Error::InvalidCollateralRegistry))
    );

    let wrong_sac_registry = env.register(MockCollateralRegistry, ());
    let wrong_sac_client = MockCollateralRegistryClient::new(&env, &wrong_sac_registry);
    wrong_sac_client.set_lucent_admin(&admin);
    wrong_sac_client.set_star_usd(
        &env.register_stellar_asset_contract_v2(Address::generate(&env))
            .address(),
    );
    assert_eq!(
        controller.try_set_collateral_registry(&admin, &wrong_sac_registry),
        Err(Ok(Error::RegistryStarUSDMismatch))
    );

    let wrong_admin_registry = env.register(MockCollateralRegistry, ());
    let wrong_admin_client = MockCollateralRegistryClient::new(&env, &wrong_admin_registry);
    wrong_admin_client.set_lucent_admin(&Address::generate(&env));
    wrong_admin_client.set_star_usd(&sac_id);
    assert_eq!(
        controller.try_set_collateral_registry(&admin, &wrong_admin_registry),
        Err(Ok(Error::RegistryAdminMismatch))
    );

    assert_eq!(
        controller.try_collateral_registry(),
        Err(Ok(Error::RegistryNotSet))
    );
}

#[test]
fn verified_registry_binding_is_set_once() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let replacement = fixture.env.register(MockCollateralRegistry, ());
    let replacement_client = MockCollateralRegistryClient::new(&fixture.env, &replacement);
    replacement_client.set_lucent_admin(&fixture.admin);
    replacement_client.set_star_usd(&fixture.sac_id);

    assert_eq!(
        client.try_set_collateral_registry(&fixture.admin, &replacement),
        Err(Ok(Error::RegistryAlreadySet))
    );
    assert_eq!(client.collateral_registry(), fixture.registry_id);
}

#[test]
fn binding_requires_controller_to_hold_sac_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let sac_id = sac.address();
    let controller_id = env.register(StarUSDController, (&admin, &sac_id));
    let registry_id = env.register(MockCollateralRegistry, ());
    let registry = MockCollateralRegistryClient::new(&env, &registry_id);
    registry.set_lucent_admin(&admin);
    registry.set_star_usd(&sac_id);

    let controller = StarUSDControllerClient::new(&env, &controller_id);
    assert_eq!(
        controller.try_set_collateral_registry(&admin, &registry_id),
        Err(Ok(Error::ControllerNotSacAdmin))
    );
    assert_eq!(
        controller.try_collateral_registry(),
        Err(Ok(Error::RegistryNotSet))
    );
}

#[test]
fn real_contract_admin_authorizes_registry_binding_without_auth_mocking() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = env.register(MockControllerAdmin, ());
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let sac_id = sac.address();
    let controller_id = env.register(StarUSDController, (&admin, &sac_id));
    StellarAssetClient::new(&env, &sac_id).set_admin(&controller_id);

    let registry_id = env.register(MockCollateralRegistry, ());
    let registry = MockCollateralRegistryClient::new(&env, &registry_id);
    registry.set_lucent_admin(&admin);
    registry.set_star_usd(&sac_id);
    env.set_auths(&[]);

    let controller = StarUSDControllerClient::new(&env, &controller_id);
    assert!(controller
        .try_set_collateral_registry(&admin, &registry_id)
        .is_err());
    assert_eq!(
        controller.try_collateral_registry(),
        Err(Ok(Error::RegistryNotSet))
    );

    MockControllerAdminClient::new(&env, &admin).bind_registry(&controller_id, &registry_id);

    assert_eq!(controller.collateral_registry(), registry_id);
}

#[test]
fn borrower_operations_can_mint() {
    let fixture = setup();
    let operator = wasm_operator(&fixture.env);
    let active_pool = wasm_operator(&fixture.env);
    let user = Address::generate(&fixture.env);
    let amount = 25_000_000;

    authorize_mock_branch(&fixture, &operator, &active_pool);

    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    mint_with_auth(
        &controller,
        &operator,
        &fixture.controller_id,
        &user,
        amount,
    );

    let token = TokenClient::new(&fixture.env, &fixture.sac_id);
    assert_eq!(token.balance(&user), amount);
}

#[test]
fn active_pool_can_mint() {
    let fixture = setup();
    let operator = wasm_operator(&fixture.env);
    let borrower_operations = wasm_operator(&fixture.env);
    let user = Address::generate(&fixture.env);
    let amount = 10_000_000;

    authorize_mock_branch(&fixture, &borrower_operations, &operator);

    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    mint_with_auth(
        &controller,
        &operator,
        &fixture.controller_id,
        &user,
        amount,
    );

    let token = TokenClient::new(&fixture.env, &fixture.sac_id);
    assert_eq!(token.balance(&user), amount);
}

#[test]
fn only_the_bound_registry_can_change_branch_permissions() {
    let fixture = setup();
    let borrower_operations = wasm_operator(&fixture.env);
    let active_pool = wasm_operator(&fixture.env);
    let operators = StarUsdBranchOperators {
        borrower_operations: borrower_operations.clone(),
        active_pool: active_pool.clone(),
        trove_manager: wasm_operator(&fixture.env),
        stability_pool: wasm_operator(&fixture.env),
        branch_manager: wasm_operator(&fixture.env),
    };
    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);

    assert!(controller
        .try_register_branch_operators(&fixture.registry_id, &operators)
        .is_err());
    assert!(!controller.is_authorized_minter(&borrower_operations));
    assert!(!controller.is_authorized_minter(&active_pool));

    MockCollateralRegistryClient::new(&fixture.env, &fixture.registry_id)
        .register_controller_operators(&fixture.controller_id, &operators);
    assert!(controller.is_authorized_minter(&borrower_operations));
    assert!(controller.is_authorized_minter(&active_pool));
}

#[test]
fn malformed_and_duplicate_registration_updates_are_atomic() {
    let fixture = setup();
    let borrower_operations = wasm_operator(&fixture.env);
    let active_pool = wasm_operator(&fixture.env);
    let trove_manager = wasm_operator(&fixture.env);
    let stability_pool = wasm_operator(&fixture.env);
    let branch_manager = wasm_operator(&fixture.env);
    let operators = StarUsdBranchOperators {
        borrower_operations: borrower_operations.clone(),
        active_pool: active_pool.clone(),
        trove_manager: trove_manager.clone(),
        stability_pool: stability_pool.clone(),
        branch_manager: branch_manager.clone(),
    };
    let registry = MockCollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);

    let invalid_account = Address::generate(&fixture.env);
    let invalid = StarUsdBranchOperators {
        borrower_operations: invalid_account,
        active_pool: wasm_operator(&fixture.env),
        trove_manager: wasm_operator(&fixture.env),
        stability_pool: wasm_operator(&fixture.env),
        branch_manager: wasm_operator(&fixture.env),
    };
    assert!(registry
        .try_register_controller_operators(&fixture.controller_id, &invalid)
        .is_err());
    assert!(!controller.is_authorized_minter(&invalid.active_pool));

    registry.register_controller_operators(&fixture.controller_id, &operators);
    assert!(registry
        .try_register_controller_operators(&fixture.controller_id, &operators)
        .is_err());
    assert!(controller.is_authorized_minter(&borrower_operations));
    assert!(controller.is_authorized_minter(&active_pool));

    assert!(controller.is_authorized_minter(&borrower_operations));
    assert!(controller.is_authorized_minter(&active_pool));
    assert!(controller.is_authorized_burner(&borrower_operations));
    assert!(controller.is_authorized_burner(&trove_manager));
    assert!(controller.is_authorized_burner(&stability_pool));
    assert!(controller.is_authorized_burner(&branch_manager));
}

#[test]
fn branch_operator_allowlists_are_bounded_to_ten_branches() {
    let fixture = setup();
    let registry = MockCollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);

    for _ in 0..10 {
        registry.register_controller_operators(
            &fixture.controller_id,
            &StarUsdBranchOperators {
                borrower_operations: wasm_operator(&fixture.env),
                active_pool: wasm_operator(&fixture.env),
                trove_manager: wasm_operator(&fixture.env),
                stability_pool: wasm_operator(&fixture.env),
                branch_manager: wasm_operator(&fixture.env),
            },
        );
    }

    let rejected = StarUsdBranchOperators {
        borrower_operations: wasm_operator(&fixture.env),
        active_pool: wasm_operator(&fixture.env),
        trove_manager: wasm_operator(&fixture.env),
        stability_pool: wasm_operator(&fixture.env),
        branch_manager: wasm_operator(&fixture.env),
    };
    assert!(registry
        .try_register_controller_operators(&fixture.controller_id, &rejected)
        .is_err());
    assert!(!controller.is_authorized_minter(&rejected.borrower_operations));
    assert!(!controller.is_authorized_minter(&rejected.active_pool));
    assert!(!controller.is_authorized_burner(&rejected.trove_manager));
}

#[test]
fn unauthorized_operator_cannot_mint() {
    let fixture = setup();
    let operator = Address::generate(&fixture.env);
    let user = Address::generate(&fixture.env);
    let amount = 10_000_000;

    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let args = (&operator, &user, amount).into_val(&fixture.env);
    let invoke = MockAuthInvoke {
        contract: &fixture.controller_id,
        fn_name: "mint",
        args,
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: &operator,
        invoke: &invoke,
    }];
    let result = controller
        .mock_auths(&auths)
        .try_mint(&operator, &user, &amount);

    assert_eq!(result, Err(Ok(Error::UnauthorizedMinter)));
}

#[test]
fn rejects_non_positive_mint_amounts() {
    let fixture = setup();
    let operator = Address::generate(&fixture.env);
    let user = Address::generate(&fixture.env);

    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let args = (&operator, &user, 0_i128).into_val(&fixture.env);
    let invoke = MockAuthInvoke {
        contract: &fixture.controller_id,
        fn_name: "mint",
        args,
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: &operator,
        invoke: &invoke,
    }];
    let result = controller.mock_auths(&auths).try_mint(&operator, &user, &0);

    assert_eq!(result, Err(Ok(Error::InvalidAmount)));
}

#[test]
fn users_can_transfer_approve_and_burn_through_sac() {
    let fixture = setup();
    let minter = wasm_operator(&fixture.env);
    let active_pool = wasm_operator(&fixture.env);
    let user = Address::generate(&fixture.env);
    let receiver = Address::generate(&fixture.env);
    let spender = Address::generate(&fixture.env);

    authorize_mock_branch(&fixture, &minter, &active_pool);

    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    mint_with_auth(
        &controller,
        &minter,
        &fixture.controller_id,
        &user,
        50_000_000,
    );

    fixture.env.mock_all_auths();
    let token = TokenClient::new(&fixture.env, &fixture.sac_id);

    token.transfer(&user, MuxedAddress::from(receiver.clone()), &10_000_000);
    assert_eq!(token.balance(&user), 40_000_000);
    assert_eq!(token.balance(&receiver), 10_000_000);

    token.approve(&user, &spender, &5_000_000, &100);
    assert_eq!(token.allowance(&user, &spender), 5_000_000);

    token.transfer_from(&spender, &user, &receiver, &3_000_000);
    assert_eq!(token.balance(&user), 37_000_000);
    assert_eq!(token.balance(&receiver), 13_000_000);
    assert_eq!(token.allowance(&user, &spender), 2_000_000);

    token.burn(&user, &7_000_000);
    assert_eq!(token.balance(&user), 30_000_000);
}

#[test]
fn stability_pool_deposit_uses_sac_transfer_with_user_auth() {
    let fixture = setup();
    let minter = wasm_operator(&fixture.env);
    let active_pool = wasm_operator(&fixture.env);
    let user = Address::generate(&fixture.env);
    let stability_pool = Address::generate(&fixture.env);

    authorize_mock_branch(&fixture, &minter, &active_pool);

    let controller = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    mint_with_auth(
        &controller,
        &minter,
        &fixture.controller_id,
        &user,
        20_000_000,
    );

    fixture.env.mock_all_auths();
    let token = TokenClient::new(&fixture.env, &fixture.sac_id);
    token.transfer(
        &user,
        MuxedAddress::from(stability_pool.clone()),
        &12_000_000,
    );

    assert_eq!(token.balance(&user), 8_000_000);
    assert_eq!(token.balance(&stability_pool), 12_000_000);
}

#[test]
fn exposes_explicit_ttl_maintenance_call() {
    let fixture = setup();
    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);

    client.extend_ttl();
}

#[test]
fn admin_can_propose_upgrade() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);

    let pending = client.pending_upgrade().unwrap();
    assert_eq!(pending.wasm_hash, wasm_hash);
    assert_eq!(pending.proposed_at, 1_000);
}

#[test]
fn non_admin_cannot_propose_upgrade() {
    let fixture = setup();
    fixture.env.mock_all_auths();

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let non_admin = Address::generate(&fixture.env);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    let result = client.try_propose_upgrade(&non_admin, &wasm_hash);

    assert_eq!(result, Err(Ok(Error::NotAdmin)));
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn rejects_zero_wasm_hash_upgrade_proposal() {
    let fixture = setup();
    fixture.env.mock_all_auths();

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[0; 32]);

    let result = client.try_propose_upgrade(&fixture.admin, &wasm_hash);

    assert_eq!(result, Err(Ok(Error::InvalidUpgradeWasmHash)));
}

#[test]
fn execute_upgrade_requires_pending_upgrade() {
    let fixture = setup();
    fixture.env.mock_all_auths();

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    let result = client.try_execute_upgrade(&fixture.admin, &wasm_hash);

    assert_eq!(result, Err(Ok(Error::NoPendingUpgrade)));
}

#[test]
fn execute_upgrade_rejects_wrong_wasm_hash() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let pending_hash = BytesN::from_array(&fixture.env, &[1; 32]);
    let wrong_hash = BytesN::from_array(&fixture.env, &[2; 32]);

    client.propose_upgrade(&fixture.admin, &pending_hash);
    fixture
        .env
        .ledger()
        .set_timestamp(1_000 + client.upgrade_timelock());

    let result = client.try_execute_upgrade(&fixture.admin, &wrong_hash);

    assert_eq!(result, Err(Ok(Error::InvalidUpgradeWasmHash)));
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, pending_hash);
}

#[test]
fn execute_upgrade_requires_timelock() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);
    fixture
        .env
        .ledger()
        .set_timestamp(1_000 + client.upgrade_timelock() - 1);

    let result = client.try_execute_upgrade(&fixture.admin, &wasm_hash);

    assert_eq!(result, Err(Ok(Error::UpgradeTimelockNotElapsed)));
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, wasm_hash);
}

#[test]
fn execute_upgrade_rejects_timestamp_overflow() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);
    fixture
        .env
        .ledger()
        .set_timestamp(u64::MAX - client.upgrade_timelock() + 1);

    client.propose_upgrade(&fixture.admin, &wasm_hash);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wasm_hash),
        Err(Ok(Error::UpgradeArithmeticOverflow))
    );
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, wasm_hash);
}

#[test]
fn cancel_upgrade_clears_pending_upgrade() {
    let fixture = setup();
    fixture.env.mock_all_auths();

    let client = StarUSDControllerClient::new(&fixture.env, &fixture.controller_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);
    assert!(client.pending_upgrade().is_some());

    client.cancel_upgrade(&fixture.admin);

    assert_eq!(client.pending_upgrade(), None);
    fixture
        .env
        .ledger()
        .set_timestamp(client.upgrade_timelock());
    let result = client.try_execute_upgrade(&fixture.admin, &wasm_hash);
    assert_eq!(result, Err(Ok(Error::NoPendingUpgrade)));
}
