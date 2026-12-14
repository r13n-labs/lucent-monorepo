#![cfg(test)]

use super::*;
use crate::constants::INSTANCE_TTL_THRESHOLD;
use protocol_shared::{
    stablecoin::StarUsdBranchOperators,
    troves::{RedemptionResult, RiskParameters, RATE_SCALE},
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, Deployer as _, Events as _, Ledger,
    },
    token::StellarAssetClient,
    Address, BytesN, Env, Event, Executable, IntoVal, Symbol, Vec,
};

#[contract]
struct MockProtocolComponent;

#[contractimpl]
impl MockProtocolComponent {
    pub fn ping() {}

    pub fn pause_minting_debt(env: Env, authority: Address) {
        authority.require_auth();
        env.storage()
            .instance()
            .set(&symbol_short!("paused"), &true);
        env.storage()
            .instance()
            .set(&symbol_short!("pauser"), &authority);
    }

    pub fn unpause_minting_debt(env: Env, authority: Address) {
        authority.require_auth();
        env.storage()
            .instance()
            .set(&symbol_short!("paused"), &false);
        env.storage()
            .instance()
            .set(&symbol_short!("unpauser"), &authority);
    }

    pub fn minting_debt_allowed(env: Env) -> bool {
        !env.storage()
            .instance()
            .get(&symbol_short!("paused"))
            .unwrap_or(false)
    }

    pub fn last_pause_authority(env: Env) -> Option<Address> {
        env.storage().instance().get(&symbol_short!("pauser"))
    }

    pub fn last_unpause_authority(env: Env) -> Option<Address> {
        env.storage().instance().get(&symbol_short!("unpauser"))
    }
}

#[contracttype]
#[derive(Clone)]
enum MockControllerKey {
    Minter(Address),
    Burner(Address),
}

#[contract]
struct MockStarUsdController;

#[contractimpl]
impl MockStarUsdController {
    pub fn register_branch_operators(
        env: Env,
        registry: Address,
        operators: StarUsdBranchOperators,
    ) {
        registry.require_auth();
        for operator in [operators.borrower_operations.clone(), operators.active_pool] {
            env.storage()
                .instance()
                .set(&MockControllerKey::Minter(operator), &true);
        }
        for operator in [
            operators.borrower_operations,
            operators.trove_manager,
            operators.stability_pool,
            operators.branch_manager,
        ] {
            env.storage()
                .instance()
                .set(&MockControllerKey::Burner(operator), &true);
        }
    }

    pub fn is_authorized_minter(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .has(&MockControllerKey::Minter(operator))
    }

    pub fn is_authorized_burner(env: Env, operator: Address) -> bool {
        env.storage()
            .instance()
            .has(&MockControllerKey::Burner(operator))
    }
}

#[contract]
struct MockTroveNft;

#[contractimpl]
impl MockTroveNft {
    pub fn __constructor(env: Env, trove_manager: Address, borrower_operations: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("tm"), &trove_manager);
        env.storage()
            .instance()
            .set(&symbol_short!("bo"), &borrower_operations);
    }

    pub fn matches_components(
        env: Env,
        trove_manager: Address,
        borrower_operations: Address,
    ) -> bool {
        env.storage()
            .instance()
            .get::<_, Address>(&symbol_short!("tm"))
            == Some(trove_manager)
            && env
                .storage()
                .instance()
                .get::<_, Address>(&symbol_short!("bo"))
                == Some(borrower_operations)
    }

    pub fn set_components(env: Env, trove_manager: Address, borrower_operations: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("tm"), &trove_manager);
        env.storage()
            .instance()
            .set(&symbol_short!("bo"), &borrower_operations);
    }
}

#[contract]
struct MockTroveManager;

#[contractimpl]
impl MockTroveManager {
    pub fn set_ownership_components(env: Env, borrower_operations: Address, trove_nft: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("bo"), &borrower_operations);
        env.storage()
            .instance()
            .set(&symbol_short!("nft"), &trove_nft);
    }

    pub fn matches_ownership_components(
        env: Env,
        borrower_operations: Address,
        trove_nft: Address,
    ) -> bool {
        env.storage()
            .instance()
            .get::<_, Address>(&symbol_short!("bo"))
            == Some(borrower_operations)
            && env
                .storage()
                .instance()
                .get::<_, Address>(&symbol_short!("nft"))
                == Some(trove_nft)
    }
}

#[contract]
struct MockBranchFactory;

#[contractimpl]
impl MockBranchFactory {
    pub fn propose(env: Env, registry: Address, branch: Branch) {
        let factory = env.current_contract_address();
        CollateralRegistryClient::new(&env, &registry).propose_new_branch(&factory, &branch);
    }

    pub fn execute(env: Env, registry: Address, token: Address) {
        let factory = env.current_contract_address();
        CollateralRegistryClient::new(&env, &registry).execute_new_branch(&factory, &token);
    }
}

#[contract]
struct MockRedemptionBranch;

#[contractimpl]
impl MockRedemptionBranch {
    pub fn __constructor(env: Env, iterations_to_consume: u32) {
        env.storage()
            .instance()
            .set(&symbol_short!("consume"), &iterations_to_consume);
        env.storage().instance().set(&symbol_short!("last"), &0_u32);
        env.storage()
            .instance()
            .set(&symbol_short!("states"), &0_u32);
    }

    pub fn total_debt() -> i128 {
        1_000
    }

    pub fn unbacked_debt() -> i128 {
        1_000
    }

    pub fn redeemable() -> bool {
        true
    }

    pub fn redemption_price() -> i128 {
        100 * RATE_SCALE
    }

    pub fn risk_parameters() -> RiskParameters {
        test_risk_parameters()
    }

    pub fn redemption_state(env: Env) -> protocol_shared::branch::RedemptionBranchState {
        let calls = Self::state_calls(env.clone());
        env.storage()
            .instance()
            .set(&symbol_short!("states"), &(calls + 1));
        protocol_shared::branch::RedemptionBranchState {
            total_debt: Self::total_debt(),
            unbacked_debt: Self::unbacked_debt(),
            price: Self::redemption_price(),
            redemption_fee_floor: Self::risk_parameters().redemption_fee_floor,
            redeemable: Self::redeemable(),
            new_shutdown: false,
        }
    }

    pub fn state_calls(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&symbol_short!("states"))
            .unwrap()
    }

    pub fn redeem_collateral(
        env: Env,
        _operator: Address,
        _redeemer: Address,
        amount: i128,
        _price: i128,
        _redemption_rate: i128,
        max_iterations: u32,
    ) -> RedemptionResult {
        env.storage()
            .instance()
            .set(&symbol_short!("last"), &max_iterations);
        let consume: u32 = env
            .storage()
            .instance()
            .get(&symbol_short!("consume"))
            .unwrap();
        RedemptionResult {
            requested_debt: amount,
            redeemed_debt: 0,
            collateral_sent: 0,
            collateral_fee: 0,
            iterations: consume.min(max_iterations),
        }
    }

    pub fn last_limit(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&symbol_short!("last"))
            .unwrap()
    }
}

fn test_risk_parameters() -> RiskParameters {
    RiskParameters {
        minimum_collateral_ratio: RATE_SCALE * 11 / 10,
        critical_collateral_ratio: RATE_SCALE * 3 / 2,
        shutdown_collateral_ratio: RATE_SCALE,
        batch_collateral_ratio_buffer: RATE_SCALE / 20,
        minimum_debt: 100,
        debt_cap: 1_000_000,
        minimum_annual_interest_rate: RATE_SCALE / 100,
        maximum_annual_interest_rate: RATE_SCALE / 2,
        maximum_annual_batch_fee: RATE_SCALE / 10,
        minimum_rate_change_period: 60,
        rate_change_cooldown: 86_400,
        upfront_interest_period: 604_800,
        stability_pool_yield_split: RATE_SCALE / 2,
        liquidation_penalty_sp: RATE_SCALE / 20,
        liquidation_penalty_redist: RATE_SCALE / 10,
        collateral_gas_comp_divisor: 200,
        collateral_gas_comp_cap: 1,
        minimum_stability_pool_balance: 1,
        urgent_redemption_bonus: RATE_SCALE / 50,
        redemption_fee_floor: RATE_SCALE / 200,
    }
}

struct Fixture {
    env: Env,
    registry_id: Address,
    star_usd: Address,
    admin: Address,
    branch_factory: Address,
}

#[derive(Clone)]
struct BranchFixture {
    token: Address,
    trove_manager: Address,
    trove_nft: Address,
    stability_pool: Address,
    borrower_operations: Address,
    active_pool: Address,
    branch_manager: Address,
}

impl BranchFixture {
    fn as_branch(&self) -> Branch {
        Branch {
            token: self.token.clone(),
            trove_manager: self.trove_manager.clone(),
            trove_nft: self.trove_nft.clone(),
            stability_pool: self.stability_pool.clone(),
            borrower_operations: self.borrower_operations.clone(),
            active_pool: self.active_pool.clone(),
            branch_manager: self.branch_manager.clone(),
        }
    }
}

fn stellar_asset(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn ledger_account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn component(env: &Env) -> Address {
    env.register(MockProtocolComponent, ())
}

fn register_registry(env: &Env, star_usd: &Address, admin: &Address) -> Address {
    register_registry_with_initial(env, star_usd, admin, &Vec::new(env))
}

fn register_registry_with_initial(
    env: &Env,
    star_usd: &Address,
    admin: &Address,
    initial_collaterals: &Vec<Address>,
) -> Address {
    let controller = env.register(MockStarUsdController, ());
    StellarAssetClient::new(env, star_usd).set_admin(&controller);
    env.register(CollateralRegistry, (star_usd, admin, initial_collaterals))
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();

    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let registry_id = register_registry(&env, &star_usd, &admin);
    let branch_factory = env.register(MockBranchFactory, ());
    CollateralRegistryClient::new(&env, &registry_id).set_branch_factory(&admin, &branch_factory);

    Fixture {
        env,
        registry_id,
        star_usd,
        admin,
        branch_factory,
    }
}

fn branch(env: &Env) -> BranchFixture {
    let trove_manager = env.register(MockTroveManager, ());
    let borrower_operations = component(env);
    let trove_nft = env.register(
        MockTroveNft,
        (trove_manager.clone(), borrower_operations.clone()),
    );
    MockTroveManagerClient::new(env, &trove_manager)
        .set_ownership_components(&borrower_operations, &trove_nft);
    BranchFixture {
        token: stellar_asset(env),
        trove_manager,
        trove_nft,
        stability_pool: component(env),
        borrower_operations,
        active_pool: component(env),
        branch_manager: component(env),
    }
}

fn propose_branch(
    client: &CollateralRegistryClient,
    branch_factory: &Address,
    branch: &BranchFixture,
) {
    client.propose_new_branch(branch_factory, &branch.as_branch());
}

fn activate_branch(
    client: &CollateralRegistryClient,
    branch_factory: &Address,
    branch: &BranchFixture,
) {
    propose_branch(client, branch_factory, branch);
    let executable_at = client.pending_branch(&branch.token).executable_at;
    client.env.ledger().set_timestamp(executable_at);
    client.execute_new_branch(branch_factory, &branch.token);
}

#[test]
fn initializes_registry() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);

    assert_eq!(client.lucent_admin(), fixture.admin);
    assert_eq!(client.pending_lucent_admin(), None);
    assert_eq!(client.pause_guardian(), fixture.admin);
    assert_eq!(client.star_usd(), fixture.star_usd);
    assert_eq!(client.branch_factory(), fixture.branch_factory);
    assert_eq!(client.total_collaterals(), 0);
    assert_eq!(client.pending_branch_count(), 0);
    assert_eq!(client.initial_collaterals(), Vec::new(&fixture.env));
    assert_eq!(client.get_tokens().len(), 0);
    assert_eq!(client.max_collaterals(), MAX_COLLATERALS);
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);
    assert_eq!(
        client.branch_activation_timelock(),
        BRANCH_ACTIVATION_TIMELOCK_SECONDS
    );
    assert_eq!(client.upgrade_timelock(), 7 * 24 * 60 * 60);
    assert_eq!(client.pending_upgrade(), None);
    assert_eq!(client.base_rate(), RATE_SCALE);
    assert_eq!(client.decayed_base_rate(), RATE_SCALE);
}

#[test]
fn bootstrapping_base_rate_decays_with_six_hour_half_life() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let started = fixture.env.ledger().timestamp();
    assert_eq!(client.base_rate(), RATE_SCALE);
    assert_eq!(client.decayed_base_rate(), RATE_SCALE);

    fixture.env.ledger().set_timestamp(started + 6 * 60 * 60);
    let six_hours = client.decayed_base_rate();
    assert!(
        six_hours > RATE_SCALE * 49 / 100 && six_hours < RATE_SCALE * 51 / 100,
        "6h half-life, got {six_hours}"
    );

    fixture.env.ledger().set_timestamp(started + 24 * 60 * 60);
    let day = client.decayed_base_rate();
    assert!(
        day > RATE_SCALE * 6 / 100 && day < RATE_SCALE * 65 / 1_000,
        "24h decayed base ~6.25%, got {day}"
    );

    fixture.env.ledger().set_timestamp(started + 48 * 60 * 60);
    let two_days = client.decayed_base_rate();
    assert!(
        two_days > RATE_SCALE * 3 / 1_000 && two_days < RATE_SCALE * 5 / 1_000,
        "48h decayed base ~0.39%, got {two_days}"
    );

    fixture.env.ledger().set_timestamp(started + 72 * 60 * 60);
    let three_days = client.decayed_base_rate();
    assert!(
        three_days < RATE_SCALE / 200,
        "72h stored rate below the 0.5% fee floor, got {three_days}"
    );
    assert_eq!(client.base_rate(), RATE_SCALE);
}

fn redeemable_mock_branch(fixture: &Fixture) -> (CollateralRegistryClient<'_>, Address) {
    let registry = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let manager = fixture.env.register(MockRedemptionBranch, (1_u32,));
    let mut branch = branch(&fixture.env);
    branch.branch_manager = manager;
    activate_branch(&registry, &fixture.branch_factory, &branch);
    (registry, branch.token)
}

#[test]
fn early_redemption_rejects_a_realistic_maximum_fee() {
    let fixture = setup();
    let (registry, _token) = redeemable_mock_branch(&fixture);
    let redeemer = Address::generate(&fixture.env);
    StellarAssetClient::new(&fixture.env, &fixture.star_usd).mint(&redeemer, &1_i128);
    let max_fee = RATE_SCALE / 20;
    assert_eq!(
        registry.try_redeem_collateral(&redeemer, &1_i128, &max_fee, &1_u32),
        Err(Ok(Error::InvalidMaximumFee))
    );
}

#[test]
fn redemption_accepts_a_realistic_maximum_fee_after_bootstrap_decay() {
    let fixture = setup();
    let started = fixture.env.ledger().timestamp();
    let (registry, _token) = redeemable_mock_branch(&fixture);
    fixture.env.ledger().set_timestamp(started + 48 * 60 * 60);
    let redeemer = Address::generate(&fixture.env);
    StellarAssetClient::new(&fixture.env, &fixture.star_usd).mint(&redeemer, &1_i128);
    let max_fee = RATE_SCALE / 20;
    let result = registry.redeem_collateral(&redeemer, &1_i128, &max_fee, &1_u32);
    assert_eq!(result.requested_debt, 1);
}

#[test]
fn constructor_emits_typed_event() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let registry_id = register_registry(&env, &star_usd, &admin);

    let expected = RegistryInitialized {
        star_usd,
        lucent_admin: admin,
        initial_collaterals: Vec::new(&env),
    };
    assert_eq!(
        env.events().all().filter_by_contract(&registry_id),
        [expected.to_xdr(&env, &registry_id)]
    );
}

#[test]
fn constructor_requires_expected_admin_authorization_tree() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let initial_collaterals = Vec::<Address>::new(&env);
    let registry_id = register_registry(&env, &star_usd, &admin);

    assert_eq!(
        env.auths(),
        [(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    registry_id,
                    Symbol::new(&env, "__constructor"),
                    (&star_usd, &admin, &initial_collaterals).into_val(&env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
}

#[test]
#[should_panic]
fn constructor_rejects_invalid_star_usd() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let non_sac = ledger_account(&env);

    env.register(
        CollateralRegistry,
        (&non_sac, &admin, &Vec::<Address>::new(&env)),
    );
}

#[test]
#[should_panic]
fn constructor_rejects_sac_as_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let invalid_admin = stellar_asset(&env);

    env.register(
        CollateralRegistry,
        (&star_usd, &invalid_admin, &Vec::<Address>::new(&env)),
    );
}

#[test]
fn initial_collateral_activates_immediately_and_exemption_is_consumed() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let initial = branch(&env);
    let second_initial = branch(&env);
    let registry_id = register_registry_with_initial(
        &env,
        &star_usd,
        &admin,
        &soroban_sdk::vec![&env, initial.token.clone(), second_initial.token.clone()],
    );
    let factory = env.register(MockBranchFactory, ());
    let client = CollateralRegistryClient::new(&env, &registry_id);
    client.set_branch_factory(&admin, &factory);

    assert_eq!(
        client.initial_collaterals(),
        soroban_sdk::vec![&env, initial.token.clone(), second_initial.token.clone()]
    );
    assert!(client.is_initial_collateral(&initial.token));
    propose_branch(&client, &factory, &initial);
    let pending = client.pending_branch(&initial.token);
    assert_eq!(pending.proposed_at, 1_000);
    assert_eq!(pending.executable_at, 1_000);

    client.execute_new_branch(&factory, &initial.token);
    assert!(client.is_branch_active(&initial.token));
    assert!(!client.is_initial_collateral(&initial.token));
    assert!(client.is_initial_collateral(&second_initial.token));
    assert_eq!(
        client.initial_collaterals(),
        soroban_sdk::vec![&env, second_initial.token.clone()]
    );

    propose_branch(&client, &factory, &second_initial);
    assert_eq!(
        client.pending_branch(&second_initial.token).executable_at,
        1_000
    );
    client.execute_new_branch(&factory, &second_initial.token);
    assert_eq!(client.initial_collaterals(), Vec::new(&env));

    let future = branch(&env);
    propose_branch(&client, &factory, &future);
    assert_eq!(
        client.pending_branch(&future.token).executable_at,
        1_000 + BRANCH_ACTIVATION_TIMELOCK_SECONDS
    );
    assert_eq!(
        client.try_execute_new_branch(&factory, &future.token),
        Err(Ok(Error::BranchActivationTimelockNotElapsed))
    );
}

#[test]
#[should_panic]
fn constructor_rejects_duplicate_initial_collateral() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let token = stellar_asset(&env);
    let initial = soroban_sdk::vec![&env, token.clone(), token];

    register_registry_with_initial(&env, &star_usd, &admin, &initial);
}

#[test]
#[should_panic]
fn constructor_rejects_star_usd_as_initial_collateral() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let initial = soroban_sdk::vec![&env, star_usd.clone()];

    register_registry_with_initial(&env, &star_usd, &admin, &initial);
}

#[test]
#[should_panic]
fn constructor_rejects_too_many_initial_collaterals() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let mut initial = Vec::new(&env);
    for _ in 0..=MAX_COLLATERALS {
        initial.push_back(stellar_asset(&env));
    }

    register_registry_with_initial(&env, &star_usd, &admin, &initial);
}

#[test]
fn factory_must_be_a_wasm_contract_and_is_set_once() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let registry_id = register_registry(&env, &star_usd, &admin);
    let client = CollateralRegistryClient::new(&env, &registry_id);
    let account = ledger_account(&env);

    assert_eq!(
        client.try_set_branch_factory(&admin, &account),
        Err(Ok(Error::InvalidBranchFactory))
    );
    assert_eq!(
        client.try_set_branch_factory(&admin, &registry_id),
        Err(Ok(Error::InvalidBranchFactory))
    );
    assert_eq!(
        client.try_branch_factory(),
        Err(Ok(Error::BranchFactoryNotSet))
    );

    let factory = env.register(MockBranchFactory, ());
    client.set_branch_factory(&admin, &factory);
    let expected = BranchFactorySet {
        branch_factory: factory.clone(),
    };
    assert_eq!(
        env.events().all().filter_by_contract(&registry_id),
        [expected.to_xdr(&env, &registry_id)]
    );
    let replacement = env.register(MockBranchFactory, ());
    assert_eq!(
        client.try_set_branch_factory(&admin, &replacement),
        Err(Ok(Error::BranchFactoryAlreadySet))
    );
    assert_eq!(client.branch_factory(), factory);
}

#[test]
fn only_admin_can_set_factory() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let registry_id = register_registry(&env, &star_usd, &admin);
    let client = CollateralRegistryClient::new(&env, &registry_id);
    let non_admin = Address::generate(&env);
    let factory = env.register(MockBranchFactory, ());

    assert_eq!(
        client.try_set_branch_factory(&non_admin, &factory),
        Err(Ok(Error::NotLucentAdmin))
    );
}

#[test]
fn admin_transfer_requires_pending_admin_acceptance() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let new_admin = ledger_account(&fixture.env);
    let wrong_admin = ledger_account(&fixture.env);

    client.propose_lucent_admin(&fixture.admin, &new_admin);
    let proposed = LucentAdminProposed {
        current_admin: fixture.admin.clone(),
        pending_admin: new_admin.clone(),
    };
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.registry_id),
        [proposed.to_xdr(&fixture.env, &fixture.registry_id)]
    );
    assert_eq!(client.lucent_admin(), fixture.admin);
    assert_eq!(client.pending_lucent_admin(), Some(new_admin.clone()));
    assert_eq!(
        client.try_accept_lucent_admin(&wrong_admin),
        Err(Ok(Error::NotPendingLucentAdmin))
    );

    client.accept_lucent_admin(&new_admin);
    let transferred = LucentAdminTransferred {
        new_admin: new_admin.clone(),
        old_admin: fixture.admin.clone(),
    };
    let guardian_transferred = PauseGuardianChanged {
        old_guardian: fixture.admin.clone(),
        new_guardian: new_admin.clone(),
    };
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.registry_id),
        [
            guardian_transferred.to_xdr(&fixture.env, &fixture.registry_id),
            transferred.to_xdr(&fixture.env, &fixture.registry_id),
        ]
    );
    assert_eq!(client.lucent_admin(), new_admin);
    assert_eq!(client.pause_guardian(), new_admin);
    assert_eq!(client.pending_lucent_admin(), None);
    assert_eq!(
        client.try_propose_lucent_admin(&fixture.admin, &wrong_admin),
        Err(Ok(Error::NotLucentAdmin))
    );
}

#[test]
fn dedicated_guardian_pauses_one_branch_but_cannot_change_registry_admin() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let value = branch(&fixture.env);
    let guardian = ledger_account(&fixture.env);
    let stranger = ledger_account(&fixture.env);
    activate_branch(&client, &fixture.branch_factory, &value);

    client.set_pause_guardian(&fixture.admin, &guardian);
    assert_eq!(client.pause_guardian(), guardian);
    assert_eq!(
        client.try_pause_branch_minting(&stranger, &value.token),
        Err(Ok(Error::NotPauseGuardian))
    );
    assert!(
        MockProtocolComponentClient::new(&fixture.env, &value.branch_manager)
            .minting_debt_allowed()
    );

    client.pause_branch_minting(&guardian, &value.token);
    let manager = MockProtocolComponentClient::new(&fixture.env, &value.branch_manager);
    assert!(!manager.minting_debt_allowed());
    assert_eq!(
        manager.last_pause_authority(),
        Some(fixture.registry_id.clone())
    );
    assert_eq!(
        client.try_propose_lucent_admin(&guardian, &stranger),
        Err(Ok(Error::NotLucentAdmin))
    );
    assert_eq!(
        client.try_unpause_branch_minting(&guardian, &value.token),
        Err(Ok(Error::NotLucentAdmin))
    );
    client.unpause_branch_minting(&fixture.admin, &value.token);
    assert!(manager.minting_debt_allowed());
    assert_eq!(
        manager.last_unpause_authority(),
        Some(fixture.registry_id.clone())
    );
}

#[test]
fn bounded_pause_and_unpause_batches_reach_the_registry_bound_of_ten() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let guardian = ledger_account(&fixture.env);
    client.set_pause_guardian(&fixture.admin, &guardian);

    assert_eq!(
        client.try_pause_all_branches_batch(&guardian, &0, &MAX_BRANCHES_PER_BATCH),
        Err(Ok(Error::NoBranchesRegistered))
    );
    assert_eq!(
        client.try_unpause_all_branches_batch(&fixture.admin, &0, &MAX_BRANCHES_PER_BATCH),
        Err(Ok(Error::NoBranchesRegistered))
    );

    let mut managers = Vec::new(&fixture.env);
    for _ in 0..MAX_COLLATERALS {
        let value = branch(&fixture.env);
        activate_branch(&client, &fixture.branch_factory, &value);
        managers.push_back(value.branch_manager);
    }

    assert_eq!(
        client.try_pause_all_branches_batch(&guardian, &0, &0),
        Err(Ok(Error::InvalidBranchBatch))
    );
    assert_eq!(
        client.try_pause_all_branches_batch(&guardian, &0, &(MAX_BRANCHES_PER_BATCH + 1)),
        Err(Ok(Error::InvalidBranchBatch))
    );

    let mut next_index = 0;
    let mut total_paused = 0;
    loop {
        let result =
            client.pause_all_branches_batch(&guardian, &next_index, &MAX_BRANCHES_PER_BATCH);
        assert!(result.branches_processed <= MAX_BRANCHES_PER_BATCH);
        total_paused += result.branches_processed;
        next_index = result.next_index;
        if result.end_reached {
            break;
        }
    }
    assert_eq!(total_paused, MAX_COLLATERALS);
    assert_eq!(next_index, MAX_COLLATERALS);
    for manager in managers.iter() {
        let manager = MockProtocolComponentClient::new(&fixture.env, &manager);
        assert!(!manager.minting_debt_allowed());
        assert_eq!(
            manager.last_pause_authority(),
            Some(fixture.registry_id.clone())
        );
    }

    assert_eq!(
        client.try_unpause_all_branches_batch(&guardian, &0, &MAX_BRANCHES_PER_BATCH),
        Err(Ok(Error::NotLucentAdmin))
    );
    let new_admin = ledger_account(&fixture.env);
    client.propose_lucent_admin(&fixture.admin, &new_admin);
    client.accept_lucent_admin(&new_admin);
    assert_eq!(
        client.try_unpause_all_branches_batch(&fixture.admin, &0, &MAX_BRANCHES_PER_BATCH,),
        Err(Ok(Error::NotLucentAdmin))
    );

    let mut next_index = 0;
    let mut total_unpaused = 0;
    loop {
        let result =
            client.unpause_all_branches_batch(&new_admin, &next_index, &MAX_BRANCHES_PER_BATCH);
        total_unpaused += result.branches_processed;
        next_index = result.next_index;
        if result.end_reached {
            break;
        }
    }
    assert_eq!(total_unpaused, MAX_COLLATERALS);
    for manager in managers.iter() {
        let manager = MockProtocolComponentClient::new(&fixture.env, &manager);
        assert!(manager.minting_debt_allowed());
        assert_eq!(
            manager.last_unpause_authority(),
            Some(fixture.registry_id.clone())
        );
    }
}

#[test]
fn rejects_invalid_admin_transfer() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);

    assert_eq!(
        client.try_propose_lucent_admin(&fixture.admin, &fixture.admin),
        Err(Ok(Error::InvalidLucentAdmin))
    );
    assert_eq!(
        client.try_accept_lucent_admin(&fixture.admin),
        Err(Ok(Error::NoPendingLucentAdmin))
    );
}

#[test]
fn real_factory_invoker_authorizes_registration_without_auth_mocking() {
    let fixture = setup();
    let registry = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let factory = MockBranchFactoryClient::new(&fixture.env, &fixture.branch_factory);
    let branch = branch(&fixture.env);
    fixture.env.set_auths(&[]);

    let impersonation =
        registry.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch());
    assert!(impersonation.is_err());

    factory.propose(&fixture.registry_id, &branch.as_branch());
    assert_eq!(registry.pending_branch_count(), 1);

    let executable_at = registry.pending_branch(&branch.token).executable_at;
    fixture.env.ledger().set_timestamp(executable_at);
    factory.execute(&fixture.registry_id, &branch.token);

    assert_eq!(registry.total_collaterals(), 1);
    assert!(registry.is_branch_active(&branch.token));
}

#[test]
fn proposal_is_exact_and_activation_is_timelocked() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);
    fixture.env.ledger().set_timestamp(1_000);

    propose_branch(&client, &fixture.branch_factory, &branch);
    let pending = client.pending_branch(&branch.token);
    assert_eq!(pending.branch, branch.as_branch());
    assert_eq!(pending.proposed_at, 1_000);
    assert_eq!(
        pending.executable_at,
        1_000 + BRANCH_ACTIVATION_TIMELOCK_SECONDS
    );
    assert_eq!(client.pending_branch_count(), 1);
    assert_eq!(client.total_collaterals(), 0);

    fixture
        .env
        .ledger()
        .set_timestamp(pending.executable_at - 1);
    assert_eq!(
        client.try_execute_new_branch(&fixture.branch_factory, &branch.token),
        Err(Ok(Error::BranchActivationTimelockNotElapsed))
    );
    fixture.env.ledger().set_timestamp(pending.executable_at);
    client.execute_new_branch(&fixture.branch_factory, &branch.token);

    assert_eq!(client.pending_branch_count(), 0);
    assert_eq!(client.total_collaterals(), 1);
    assert_eq!(client.get_branch(&branch.token), branch.as_branch());
}

#[test]
fn rejects_branch_proposal_when_activation_time_overflows() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);
    fixture.env.ledger().set_timestamp(u64::MAX);

    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::ArithmeticOverflow))
    );
    assert_eq!(client.pending_branch_count(), 0);
}

#[test]
fn proposal_and_activation_emit_typed_events() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);
    fixture.env.ledger().set_timestamp(2_000);

    propose_branch(&client, &fixture.branch_factory, &branch);
    let proposed = BranchProposed {
        token: branch.token.clone(),
        branch: branch.as_branch(),
        proposed_at: 2_000,
        executable_at: 2_000 + BRANCH_ACTIVATION_TIMELOCK_SECONDS,
    };
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.registry_id),
        [proposed.to_xdr(&fixture.env, &fixture.registry_id)]
    );

    fixture
        .env
        .ledger()
        .set_timestamp(2_000 + BRANCH_ACTIVATION_TIMELOCK_SECONDS);
    client.execute_new_branch(&fixture.branch_factory, &branch.token);
    let activated = BranchActivated {
        token: branch.token.clone(),
        index: 0,
        branch: branch.as_branch(),
    };
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.registry_id),
        [activated.to_xdr(&fixture.env, &fixture.registry_id)]
    );
}

#[test]
fn admin_can_cancel_proposal_and_free_slot() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);

    propose_branch(&client, &fixture.branch_factory, &branch);
    client.cancel_branch_proposal(&fixture.admin, &branch.token);
    let canceled = BranchProposalCanceled {
        token: branch.token.clone(),
    };
    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.registry_id),
        [canceled.to_xdr(&fixture.env, &fixture.registry_id)]
    );

    assert_eq!(client.pending_branch_count(), 0);
    assert_eq!(
        client.try_pending_branch(&branch.token),
        Err(Ok(Error::BranchProposalNotFound))
    );
    assert_eq!(
        client.try_execute_new_branch(&fixture.branch_factory, &branch.token),
        Err(Ok(Error::BranchProposalNotFound))
    );

    propose_branch(&client, &fixture.branch_factory, &branch);
    assert_eq!(client.pending_branch_count(), 1);
}

#[test]
fn non_admin_cannot_cancel_proposal() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);
    let non_admin = Address::generate(&fixture.env);
    propose_branch(&client, &fixture.branch_factory, &branch);

    assert_eq!(
        client.try_cancel_branch_proposal(&non_admin, &branch.token),
        Err(Ok(Error::NotLucentAdmin))
    );
    assert_eq!(client.pending_branch_count(), 1);
}

#[test]
fn rejects_duplicate_pending_and_registered_tokens() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);

    propose_branch(&client, &fixture.branch_factory, &branch);
    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::BranchProposalAlreadyExists))
    );

    let executable_at = client.pending_branch(&branch.token).executable_at;
    fixture.env.ledger().set_timestamp(executable_at);
    client.execute_new_branch(&fixture.branch_factory, &branch.token);
    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::TokenAlreadyRegistered))
    );
}

#[test]
fn pending_and_active_branches_share_bounded_capacity() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);

    let pending = branch(&fixture.env);
    propose_branch(&client, &fixture.branch_factory, &pending);
    for _ in 0..(MAX_COLLATERALS - 1) {
        let branch = branch(&fixture.env);
        activate_branch(&client, &fixture.branch_factory, &branch);
    }

    let extra = branch(&fixture.env);
    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &extra.as_branch()),
        Err(Ok(Error::MaxCollateralsReached))
    );
    assert_eq!(client.total_collaterals(), MAX_COLLATERALS - 1);
    assert_eq!(client.pending_branch_count(), 1);
}

#[test]
fn redemption_iteration_budget_is_shared_across_branches() {
    let fixture = setup();
    let registry = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let first_manager = fixture.env.register(MockRedemptionBranch, (3_u32,));
    let second_manager = fixture.env.register(MockRedemptionBranch, (5_u32,));
    let mut first = branch(&fixture.env);
    first.branch_manager = first_manager.clone();
    let mut second = branch(&fixture.env);
    second.branch_manager = second_manager.clone();
    activate_branch(&registry, &fixture.branch_factory, &first);
    activate_branch(&registry, &fixture.branch_factory, &second);

    let redeemer = Address::generate(&fixture.env);
    soroban_sdk::token::StellarAssetClient::new(&fixture.env, &fixture.star_usd)
        .mint(&redeemer, &100_i128);
    let result = registry.redeem_collateral(&redeemer, &100_i128, &RATE_SCALE, &1_u32);
    assert_eq!(result.redeemed_debt, 0);
    assert_eq!(result.branches_used, 0);
    assert_eq!(
        MockRedemptionBranchClient::new(&fixture.env, &first_manager).last_limit(),
        1
    );
    assert_eq!(
        MockRedemptionBranchClient::new(&fixture.env, &second_manager).last_limit(),
        0
    );
    assert_eq!(
        MockRedemptionBranchClient::new(&fixture.env, &first_manager).state_calls(),
        1
    );
    assert_eq!(
        MockRedemptionBranchClient::new(&fixture.env, &second_manager).state_calls(),
        1
    );
    for limit in [6_u32, 0, u32::MAX] {
        registry.redeem_collateral(&redeemer, &100_i128, &RATE_SCALE, &limit);
        let expected = if limit == 0 { u32::MAX } else { limit };
        assert_eq!(
            MockRedemptionBranchClient::new(&fixture.env, &first_manager).last_limit(),
            expected
        );
        assert_eq!(
            MockRedemptionBranchClient::new(&fixture.env, &second_manager).last_limit(),
            expected - 3
        );
    }
}

#[test]
fn accepts_a_sac_collateral_address_without_a_wrapper() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);

    activate_branch(&client, &fixture.branch_factory, &branch);

    assert_eq!(client.get_token(&0), branch.token);
    assert!(matches!(
        branch.token.executable(),
        Some(Executable::StellarAsset)
    ));
}

#[test]
fn rejects_star_usd_or_wasm_as_collateral() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let mut branch = branch(&fixture.env);
    branch.token = fixture.star_usd.clone();

    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::InvalidCollateralToken))
    );

    branch.token = component(&fixture.env);
    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::InvalidCollateralToken))
    );
}

#[test]
fn rejects_non_contract_or_duplicate_components() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let mut branch = branch(&fixture.env);
    branch.active_pool = ledger_account(&fixture.env);

    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::InvalidBranchComponent))
    );

    branch.active_pool = branch.borrower_operations.clone();
    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &branch.as_branch()),
        Err(Ok(Error::InvalidBranchConfiguration))
    );
}

#[test]
fn rejects_mismatched_trove_nft_at_proposal_and_activation() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let mut mismatched = branch(&fixture.env);
    mismatched.borrower_operations = component(&fixture.env);

    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &mismatched.as_branch()),
        Err(Ok(Error::InvalidBranchConfiguration))
    );

    let pending = branch(&fixture.env);
    propose_branch(&client, &fixture.branch_factory, &pending);
    MockTroveNftClient::new(&fixture.env, &pending.trove_nft)
        .set_components(&pending.trove_manager, &component(&fixture.env));
    let executable_at = client.pending_branch(&pending.token).executable_at;
    fixture.env.ledger().set_timestamp(executable_at);

    assert_eq!(
        client.try_execute_new_branch(&fixture.branch_factory, &pending.token),
        Err(Ok(Error::InvalidBranchConfiguration))
    );
    assert_eq!(client.pending_branch_count(), 1);
    assert_eq!(client.total_collaterals(), 0);
}

#[test]
fn component_addresses_cannot_be_reused_after_registration() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let first = branch(&fixture.env);
    activate_branch(&client, &fixture.branch_factory, &first);
    let mut second = branch(&fixture.env);
    second.trove_manager = first.active_pool.clone();

    assert_eq!(
        client.try_propose_new_branch(&fixture.branch_factory, &second.as_branch()),
        Err(Ok(Error::ComponentAlreadyRegistered))
    );
}

#[test]
fn activated_branch_is_queryable_and_roles_are_branch_owned() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let branch = branch(&fixture.env);
    activate_branch(&client, &fixture.branch_factory, &branch);

    assert_eq!(client.total_collaterals(), 1);
    assert_eq!(client.get_token(&0), branch.token);
    assert_eq!(client.get_token_index(&branch.token), 0);
    assert_eq!(client.get_tokens().get(0).unwrap(), branch.token);
    assert_eq!(
        client.get_trove_manager(&branch.token),
        branch.trove_manager
    );
    assert_eq!(client.get_trove_manager_by_index(&0), branch.trove_manager);
    assert_eq!(client.get_trove_nft(&branch.token), branch.trove_nft);
    assert_eq!(client.get_trove_nft_by_index(&0), branch.trove_nft);
    assert_eq!(
        client.get_branch_manager(&branch.token),
        branch.branch_manager
    );
    assert_eq!(
        client.get_branch_manager_by_index(&0),
        branch.branch_manager
    );
    assert!(client.is_branch_active(&branch.token));
    assert!(client.is_trove_manager(&branch.trove_manager));
    assert!(client.is_branch_manager(&branch.branch_manager));
    assert!(client.is_stability_pool(&branch.stability_pool));
    assert!(client.is_borrower_operations(&branch.borrower_operations));
    assert!(client.is_active_pool(&branch.active_pool));
    assert!(client.is_registered_trove_manager(&branch.trove_manager));
    assert!(client.is_registered_branch_manager(&branch.branch_manager));
    assert!(client.is_registered_stability_pool(&branch.stability_pool));
    assert!(client.is_registered_borrower_ops(&branch.borrower_operations));
    let controller = MockStarUsdControllerClient::new(
        &fixture.env,
        &StellarAssetClient::new(&fixture.env, &fixture.star_usd).admin(),
    );
    assert!(controller.is_authorized_minter(&branch.borrower_operations));
    assert!(controller.is_authorized_minter(&branch.active_pool));
    assert!(controller.is_authorized_burner(&branch.borrower_operations));
    assert!(controller.is_authorized_burner(&branch.trove_manager));
    assert!(controller.is_authorized_burner(&branch.stability_pool));
    assert!(controller.is_authorized_burner(&branch.branch_manager));
}

#[test]
fn controller_sync_failure_rolls_back_registration_and_initial_exemption() {
    let env = Env::default();
    env.mock_all_auths();
    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let value = branch(&env);
    let initial = soroban_sdk::vec![&env, value.token.clone()];
    let registry_id = register_registry_with_initial(&env, &star_usd, &admin, &initial);
    let factory = env.register(MockBranchFactory, ());
    let registry = CollateralRegistryClient::new(&env, &registry_id);
    registry.set_branch_factory(&admin, &factory);
    propose_branch(&registry, &factory, &value);

    let sac = StellarAssetClient::new(&env, &star_usd);
    let controller = sac.admin();
    sac.set_admin(&ledger_account(&env));
    assert_eq!(
        registry.try_execute_new_branch(&factory, &value.token),
        Err(Ok(Error::InvalidStarUSDController))
    );
    assert_eq!(registry.pending_branch_count(), 1);
    assert_eq!(registry.total_collaterals(), 0);
    assert!(registry.is_initial_collateral(&value.token));

    sac.set_admin(&controller);
    registry.execute_new_branch(&factory, &value.token);
    assert_eq!(registry.pending_branch_count(), 0);
    assert_eq!(registry.total_collaterals(), 1);
    assert!(!registry.is_initial_collateral(&value.token));
}

#[test]
fn role_queries_default_false() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let operator = Address::generate(&fixture.env);

    assert!(!client.is_trove_manager(&operator));
    assert!(!client.is_branch_manager(&operator));
    assert!(!client.is_stability_pool(&operator));
    assert!(!client.is_borrower_operations(&operator));
    assert!(!client.is_active_pool(&operator));
    assert!(!client.is_registered_trove_manager(&operator));
    assert!(!client.is_registered_branch_manager(&operator));
    assert!(!client.is_registered_stability_pool(&operator));
    assert!(!client.is_registered_borrower_ops(&operator));
}

#[test]
fn missing_token_queries_return_errors() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let token = stellar_asset(&fixture.env);

    assert_eq!(
        client.try_get_token_index(&token),
        Err(Ok(Error::TokenNotRegistered))
    );
    assert_eq!(
        client.try_get_trove_manager(&token),
        Err(Ok(Error::TokenNotRegistered))
    );
    assert_eq!(
        client.try_is_branch_active(&token),
        Err(Ok(Error::TokenNotRegistered))
    );
    assert_eq!(client.try_get_token(&0), Err(Ok(Error::InvalidIndex)));
}

#[test]
fn explicit_ttl_maintenance_restores_instance_ttl() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - INSTANCE_TTL_THRESHOLD + 1);
    let before = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.registry_id);

    client.extend_ttl();

    let after = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.registry_id);
    assert!(before < INSTANCE_TTL_THRESHOLD);
    assert!(after > before);
    assert!(after >= max_ttl - 1);
}

#[test]
fn admin_can_propose_upgrade() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_000);
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);

    let pending = client.pending_upgrade().unwrap();
    assert_eq!(pending.wasm_hash, wasm_hash);
    assert_eq!(pending.proposed_at, 1_000);
}

#[test]
fn non_admin_cannot_propose_upgrade() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let non_admin = Address::generate(&fixture.env);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    assert_eq!(
        client.try_propose_upgrade(&non_admin, &wasm_hash),
        Err(Ok(Error::NotLucentAdmin))
    );
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn rejects_zero_wasm_hash_upgrade_proposal() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[0; 32]);

    assert_eq!(
        client.try_propose_upgrade(&fixture.admin, &wasm_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
}

#[test]
fn execute_upgrade_requires_pending_upgrade() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wasm_hash),
        Err(Ok(Error::NoPendingUpgrade))
    );
}

#[test]
fn execute_upgrade_rejects_wrong_wasm_hash() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_000);
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let pending_hash = BytesN::from_array(&fixture.env, &[1; 32]);
    let wrong_hash = BytesN::from_array(&fixture.env, &[2; 32]);

    client.propose_upgrade(&fixture.admin, &pending_hash);
    fixture
        .env
        .ledger()
        .set_timestamp(1_000 + client.upgrade_timelock());

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wrong_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, pending_hash);
}

#[test]
fn execute_upgrade_requires_timelock() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_000);
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);
    fixture
        .env
        .ledger()
        .set_timestamp(1_000 + client.upgrade_timelock() - 1);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wasm_hash),
        Err(Ok(Error::UpgradeTimelockNotElapsed))
    );
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, wasm_hash);
}

#[test]
fn execute_upgrade_rejects_timestamp_overflow() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);
    fixture
        .env
        .ledger()
        .set_timestamp(u64::MAX - client.upgrade_timelock() + 1);

    client.propose_upgrade(&fixture.admin, &wasm_hash);

    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wasm_hash),
        Err(Ok(Error::ArithmeticOverflow))
    );
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, wasm_hash);
}

#[test]
fn cancel_upgrade_clears_pending_upgrade() {
    let fixture = setup();
    let client = CollateralRegistryClient::new(&fixture.env, &fixture.registry_id);
    let wasm_hash = BytesN::from_array(&fixture.env, &[1; 32]);

    client.propose_upgrade(&fixture.admin, &wasm_hash);
    client.cancel_upgrade(&fixture.admin);

    assert_eq!(client.pending_upgrade(), None);
    fixture
        .env
        .ledger()
        .set_timestamp(client.upgrade_timelock());
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wasm_hash),
        Err(Ok(Error::NoPendingUpgrade))
    );
}
