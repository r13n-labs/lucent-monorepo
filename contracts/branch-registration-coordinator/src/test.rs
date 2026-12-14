#![cfg(test)]

use super::*;
use collateral_registry::{CollateralRegistry, CollateralRegistryClient};
use protocol_shared::stablecoin::StarUsdBranchOperators;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Deployer as _, Ledger},
    token::StellarAssetClient,
    Address, Env, IntoVal, Symbol,
};

#[contract]
struct MockComponent;

#[contractimpl]
impl MockComponent {
    pub fn ping() {}
}

#[contract]
struct MockStarUsdController;

#[contractimpl]
impl MockStarUsdController {
    pub fn register_branch_operators(_registry: Address, _operators: StarUsdBranchOperators) {}
}

#[contract]
struct MockTroveManager;

#[contractimpl]
impl MockTroveManager {
    pub fn matches_ownership_components(
        _borrower_operations: Address,
        _trove_nft: Address,
    ) -> bool {
        true
    }
}

#[contract]
struct MockTroveNft;

#[contractimpl]
impl MockTroveNft {
    pub fn matches_components(_trove_manager: Address, _borrower_operations: Address) -> bool {
        true
    }
}

/// Models the registry's current governance contract. Calling through this
/// contract exercises both real invoker-authentication hops:
/// governance -> coordinator -> collateral registry.
#[contract]
struct MockGovernance;

#[contractimpl]
impl MockGovernance {
    pub fn propose(env: Env, coordinator: Address, branch: Branch) {
        let admin = env.current_contract_address();
        BranchRegistrationCoordinatorClient::new(&env, &coordinator)
            .propose_branch(&admin, &branch);
    }

    pub fn execute(env: Env, coordinator: Address, token: Address) {
        let admin = env.current_contract_address();
        BranchRegistrationCoordinatorClient::new(&env, &coordinator).execute_branch(&admin, &token);
    }
}

fn account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn asset(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn component(env: &Env) -> Address {
    env.register(MockComponent, ())
}

fn install_mock_controller(env: &Env, star_usd: &Address) {
    let controller = env.register(MockStarUsdController, ());
    StellarAssetClient::new(env, star_usd).set_admin(&controller);
}

fn branch(env: &Env, token: Address) -> Branch {
    Branch {
        token,
        trove_manager: env.register(MockTroveManager, ()),
        trove_nft: env.register(MockTroveNft, ()),
        stability_pool: component(env),
        borrower_operations: component(env),
        active_pool: component(env),
        branch_manager: component(env),
    }
}

struct Fixture {
    env: Env,
    admin: Address,
    registry: Address,
    coordinator: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = env.register(MockGovernance, ());
    let star_usd = asset(&env);
    install_mock_controller(&env, &star_usd);
    let registry = env.register(
        CollateralRegistry,
        (&star_usd, &admin, &soroban_sdk::Vec::<Address>::new(&env)),
    );
    let coordinator = env.register(BranchRegistrationCoordinator, (&registry,));
    CollateralRegistryClient::new(&env, &registry).set_branch_factory(&admin, &coordinator);
    env.set_auths(&[]);
    Fixture {
        env,
        admin,
        registry,
        coordinator,
    }
}

#[test]
fn current_registry_admin_proposes_and_executes_with_real_contract_auth() {
    let fixture = setup();
    let token = asset(&fixture.env);
    let branch = branch(&fixture.env, token.clone());
    let governance = MockGovernanceClient::new(&fixture.env, &fixture.admin);
    let registry = CollateralRegistryClient::new(&fixture.env, &fixture.registry);

    governance.propose(&fixture.coordinator, &branch);
    assert_eq!(registry.pending_branch(&token).branch, branch);

    let executable_at = registry.pending_branch(&token).executable_at;
    fixture.env.ledger().set_timestamp(executable_at);
    governance.execute(&fixture.coordinator, &token);
    assert!(registry.is_branch_active(&token));
}

#[test]
fn initial_collateral_executes_immediately_through_real_contract_auth() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(5_000);
    let admin = env.register(MockGovernance, ());
    let star_usd = asset(&env);
    install_mock_controller(&env, &star_usd);
    let token = asset(&env);
    let initial = soroban_sdk::vec![&env, token.clone()];
    let registry = env.register(CollateralRegistry, (&star_usd, &admin, &initial));
    let coordinator = env.register(BranchRegistrationCoordinator, (&registry,));
    CollateralRegistryClient::new(&env, &registry).set_branch_factory(&admin, &coordinator);
    let branch = branch(&env, token.clone());
    let governance = MockGovernanceClient::new(&env, &admin);
    let registry_client = CollateralRegistryClient::new(&env, &registry);
    env.set_auths(&[]);

    governance.propose(&coordinator, &branch);
    let pending = registry_client.pending_branch(&token);
    assert_eq!(pending.proposed_at, 5_000);
    assert_eq!(pending.executable_at, 5_000);
    governance.execute(&coordinator, &token);

    assert!(registry_client.is_branch_active(&token));
    assert!(!registry_client.is_initial_collateral(&token));
}

#[test]
fn direct_factory_impersonation_and_non_admin_are_rejected() {
    let fixture = setup();
    let token = asset(&fixture.env);
    let branch = branch(&fixture.env, token);
    let registry = CollateralRegistryClient::new(&fixture.env, &fixture.registry);
    let coordinator = BranchRegistrationCoordinatorClient::new(&fixture.env, &fixture.coordinator);

    assert!(registry
        .try_propose_new_branch(&fixture.coordinator, &branch)
        .is_err());
    let non_admin = account(&fixture.env);
    assert_eq!(
        coordinator.try_propose_branch(&non_admin, &branch),
        Err(Ok(Error::NotRegistryAdmin))
    );
}

#[test]
fn follows_registry_admin_transfer_without_local_reconfiguration() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    let new_admin = account(&fixture.env);
    let registry = CollateralRegistryClient::new(&fixture.env, &fixture.registry);
    registry.propose_lucent_admin(&fixture.admin, &new_admin);
    registry.accept_lucent_admin(&new_admin);
    let coordinator = BranchRegistrationCoordinatorClient::new(&fixture.env, &fixture.coordinator);
    assert_eq!(coordinator.registry_admin(), new_admin);
    assert_eq!(
        coordinator
            .try_propose_upgrade(&fixture.admin, &BytesN::from_array(&fixture.env, &[1; 32])),
        Err(Ok(Error::NotRegistryAdmin))
    );
}

#[test]
fn constructor_requires_registry_admin_and_reports_immutable_configuration() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let star_usd = asset(&env);
    let registry = env.register(
        CollateralRegistry,
        (&star_usd, &admin, &soroban_sdk::Vec::<Address>::new(&env)),
    );
    let coordinator = env.register(BranchRegistrationCoordinator, (&registry,));

    assert_eq!(
        env.auths(),
        [(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    coordinator.clone(),
                    Symbol::new(&env, "__constructor"),
                    (&registry,).into_val(&env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );

    let client = BranchRegistrationCoordinatorClient::new(&env, &coordinator);
    assert_eq!(client.registry(), registry);
    assert_eq!(client.registry_admin(), admin);
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);
    assert_eq!(client.upgrade_timelock(), 7 * 24 * 60 * 60);
}

#[test]
#[should_panic]
fn constructor_rejects_non_contract_registry() {
    let env = Env::default();
    env.mock_all_auths();
    let invalid_registry = account(&env);
    env.register(BranchRegistrationCoordinator, (&invalid_registry,));
}

#[test]
#[should_panic]
fn constructor_rejects_registry_after_factory_is_assigned() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let registry = env.register(
        CollateralRegistry,
        (
            &asset(&env),
            &admin,
            &soroban_sdk::Vec::<Address>::new(&env),
        ),
    );
    let first = env.register(BranchRegistrationCoordinator, (&registry,));
    CollateralRegistryClient::new(&env, &registry).set_branch_factory(&admin, &first);

    env.register(BranchRegistrationCoordinator, (&registry,));
}

#[test]
fn upgrade_controls_are_current_admin_only_cancelable_and_timelocked() {
    let fixture = setup();
    fixture.env.mock_all_auths();
    fixture.env.ledger().set_timestamp(1_000);
    let client = BranchRegistrationCoordinatorClient::new(&fixture.env, &fixture.coordinator);
    let hash = BytesN::from_array(&fixture.env, &[1; 32]);
    let wrong_hash = BytesN::from_array(&fixture.env, &[2; 32]);
    let zero_hash = BytesN::from_array(&fixture.env, &[0; 32]);
    let non_admin = account(&fixture.env);

    assert_eq!(
        client.try_propose_upgrade(&non_admin, &hash),
        Err(Ok(Error::NotRegistryAdmin))
    );
    assert_eq!(
        client.try_propose_upgrade(&fixture.admin, &zero_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &hash),
        Err(Ok(Error::NoPendingUpgrade))
    );

    client.propose_upgrade(&fixture.admin, &hash);
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, hash);
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wrong_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    fixture
        .env
        .ledger()
        .set_timestamp(1_000 + client.upgrade_timelock() - 1);
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &hash),
        Err(Ok(Error::UpgradeTimelockNotElapsed))
    );
    client.cancel_upgrade(&fixture.admin);
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn explicit_ttl_maintenance_restores_instance_ttl() {
    let fixture = setup();
    let client = BranchRegistrationCoordinatorClient::new(&fixture.env, &fixture.coordinator);
    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - INSTANCE_TTL_THRESHOLD + 1);
    let before = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.coordinator);

    client.extend_ttl();

    let after = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.coordinator);
    assert!(before < INSTANCE_TTL_THRESHOLD);
    assert!(after > before);
    assert!(after >= max_ttl - 1);
}
