use std::{env as std_env, fs, path::PathBuf};

use active_pool::{ActivePoolClient, PoolRoles};
use protocol_shared::{
    stablecoin::{StarUsdBranchOperators, STAR_USD_SCALE},
    troves::{RiskParameters, TroveChange, RATE_SCALE},
};
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal, MuxedAddress,
};
use stability_pool::{Roles as StabilityPoolRoles, StabilityPoolClient};
use star_usd_controller::StarUSDControllerClient;

const ACTIVE_POOL_WASM_ENV: &str = "LUCENT_ACTIVE_POOL_WASM";
const STABILITY_POOL_WASM_ENV: &str = "LUCENT_STABILITY_POOL_WASM";
const STAR_USD_CONTROLLER_WASM_ENV: &str = "LUCENT_STAR_USD_CONTROLLER_WASM";
const UNIT: i128 = STAR_USD_SCALE;
const ONE_YEAR: u64 = 365 * 24 * 60 * 60;
const HONEST_DEPOSIT: i128 = 100 * UNIT;
const LATE_DEPOSIT: i128 = 900 * UNIT;

#[contract]
struct MockRole;

#[contractimpl]
impl MockRole {
    pub fn ping() -> bool {
        true
    }
}

#[contract]
struct MockBranchManager;

#[contractimpl]
impl MockBranchManager {
    pub fn risk_parameters() -> RiskParameters {
        risk_parameters()
    }
}

#[contract]
struct MockRegistry;

#[contractimpl]
impl MockRegistry {
    pub fn __constructor(env: Env, admin: Address, star_usd: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("admin"), &admin);
        env.storage()
            .instance()
            .set(&symbol_short!("star_usd"), &star_usd);
    }

    pub fn lucent_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&symbol_short!("admin"))
            .unwrap()
    }

    pub fn star_usd(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&symbol_short!("star_usd"))
            .unwrap()
    }

    pub fn register_branch_operators(
        env: Env,
        controller: Address,
        operators: StarUsdBranchOperators,
    ) {
        StarUSDControllerClient::new(&env, &controller)
            .register_branch_operators(&env.current_contract_address(), &operators);
    }
}

#[contract]
struct MockDebtOperator;

#[contractimpl]
impl MockDebtOperator {
    pub fn account_for_trove_change(env: Env, active_pool: Address, change: TroveChange) -> i128 {
        ActivePoolClient::new(&env, &active_pool).account_for_trove_change(
            &env.current_contract_address(),
            &change,
            &None,
        )
    }

    pub fn mint_star_usd(env: Env, controller: Address, to: Address, amount: i128) {
        StarUSDControllerClient::new(&env, &controller).mint(
            &env.current_contract_address(),
            &to,
            &amount,
        );
    }
}

fn load_wasm(variable: &str) -> Vec<u8> {
    let path = std_env::var_os(variable)
        .map(PathBuf::from)
        .unwrap_or_else(|| panic!("{variable} must point to a built Wasm file"));
    fs::read(&path).unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()))
}

fn ledger_account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn risk_parameters() -> RiskParameters {
    RiskParameters {
        minimum_collateral_ratio: RATE_SCALE * 11 / 10,
        critical_collateral_ratio: RATE_SCALE * 3 / 2,
        shutdown_collateral_ratio: RATE_SCALE,
        batch_collateral_ratio_buffer: RATE_SCALE / 20,
        minimum_debt: 100 * UNIT,
        debt_cap: 1_000_000 * UNIT,
        minimum_annual_interest_rate: RATE_SCALE / 100,
        maximum_annual_interest_rate: RATE_SCALE / 2,
        maximum_annual_batch_fee: RATE_SCALE / 10,
        minimum_rate_change_period: 60,
        rate_change_cooldown: 24 * 60 * 60,
        upfront_interest_period: 7 * 24 * 60 * 60,
        stability_pool_yield_split: RATE_SCALE / 2,
        liquidation_penalty_sp: RATE_SCALE / 20,
        liquidation_penalty_redist: RATE_SCALE / 10,
        collateral_gas_comp_divisor: 200,
        collateral_gas_comp_cap: UNIT,
        minimum_stability_pool_balance: UNIT,
        urgent_redemption_bonus: RATE_SCALE / 50,
        redemption_fee_floor: RATE_SCALE / 200,
    }
}

fn provide_with_exact_auth(
    env: &Env,
    stability_pool: &Address,
    star_usd: &Address,
    depositor: &Address,
    amount: i128,
) {
    let transfer = MockAuthInvoke {
        contract: star_usd,
        fn_name: "transfer",
        args: (
            depositor,
            MuxedAddress::from(stability_pool.clone()),
            amount,
        )
            .into_val(env),
        sub_invokes: &[],
    };
    let sub_invokes = [transfer];
    let provide = MockAuthInvoke {
        contract: stability_pool,
        fn_name: "provide",
        args: (depositor, amount, false).into_val(env),
        sub_invokes: &sub_invokes,
    };
    let auths = [MockAuth {
        address: depositor,
        invoke: &provide,
    }];
    StabilityPoolClient::new(env, stability_pool)
        .mock_auths(&auths)
        .provide(depositor, &amount, &false);
}

fn withdraw_with_exact_auth(env: &Env, stability_pool: &Address, depositor: &Address) -> i128 {
    let withdraw = MockAuthInvoke {
        contract: stability_pool,
        fn_name: "withdraw",
        args: (depositor, i128::MAX, true).into_val(env),
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: depositor,
        invoke: &withdraw,
    }];
    StabilityPoolClient::new(env, stability_pool)
        .mock_auths(&auths)
        .withdraw(depositor, &i128::MAX, &true)
}

/// Optimized artifacts are supplied by scripts/test-luc-02-wasm.sh.
#[test]
#[ignore = "run through scripts/test-luc-02-wasm.sh"]
fn real_wasm_luc_02_checkpoint_preserves_historical_yield() {
    let active_pool_wasm = load_wasm(ACTIVE_POOL_WASM_ENV);
    let stability_pool_wasm = load_wasm(STABILITY_POOL_WASM_ENV);
    let controller_wasm = load_wasm(STAR_USD_CONTROLLER_WASM_ENV);

    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths_allowing_non_root_auth();
    env.ledger().set_timestamp(1_000);

    let admin = ledger_account(&env);
    // A contract-owned router can hold SAC balances directly. A classic
    // account would need an explicit starUSD trustline in a network fixture.
    let interest_router = env.register(MockRole, ());
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let star_usd = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();

    let borrower_operations = env.register(MockDebtOperator, ());
    let trove_manager = env.register(MockRole, ());
    let default_pool = env.register(MockRole, ());
    let branch_manager = env.register(MockBranchManager, ());
    let registry = env.register(MockRegistry, (&admin, &star_usd));
    let controller = env.register(controller_wasm.as_slice(), (&admin, &star_usd));
    let active_pool = env.register(active_pool_wasm.as_slice(), (&registry, &collateral));
    let stability_pool = env.register(
        stability_pool_wasm.as_slice(),
        (&registry, &collateral, &star_usd),
    );

    StellarAssetClient::new(&env, &star_usd).set_admin(&controller);
    let controller_client = StarUSDControllerClient::new(&env, &controller);
    controller_client.set_collateral_registry(&admin, &registry);
    MockRegistryClient::new(&env, &registry).register_branch_operators(
        &controller,
        &StarUsdBranchOperators {
            borrower_operations: borrower_operations.clone(),
            active_pool: active_pool.clone(),
            trove_manager: trove_manager.clone(),
            stability_pool: stability_pool.clone(),
            branch_manager: branch_manager.clone(),
        },
    );

    let parameters = risk_parameters();
    ActivePoolClient::new(&env, &active_pool).bind_roles(
        &admin,
        &PoolRoles {
            borrower_operations: borrower_operations.clone(),
            trove_manager: trove_manager.clone(),
            stability_pool: stability_pool.clone(),
            default_pool,
            branch_manager: branch_manager.clone(),
            star_usd_controller: controller.clone(),
            interest_router,
        },
        &parameters.stability_pool_yield_split,
    );
    StabilityPoolClient::new(&env, &stability_pool).bind_roles(
        &admin,
        &StabilityPoolRoles {
            active_pool: active_pool.clone(),
            trove_manager,
            star_usd_controller: controller.clone(),
            branch_manager,
        },
    );

    let debt = 20_000 * UNIT;
    let mut change = TroveChange::zero();
    change.debt_increase = debt;
    change.new_weighted_recorded_debt = debt * (RATE_SCALE / 10);
    MockDebtOperatorClient::new(&env, &borrower_operations)
        .account_for_trove_change(&active_pool, &change);

    let honest = Address::generate(&env);
    let late = Address::generate(&env);
    MockDebtOperatorClient::new(&env, &borrower_operations).mint_star_usd(
        &controller,
        &honest,
        &HONEST_DEPOSIT,
    );
    MockDebtOperatorClient::new(&env, &borrower_operations).mint_star_usd(
        &controller,
        &late,
        &LATE_DEPOSIT,
    );

    env.set_auths(&[]);
    provide_with_exact_auth(&env, &stability_pool, &star_usd, &honest, HONEST_DEPOSIT);
    env.ledger()
        .set_timestamp(env.ledger().timestamp() + ONE_YEAR);

    let active_pool_client = ActivePoolClient::new(&env, &active_pool);
    let pending_before_entry = active_pool_client.pending_interest();
    let expected_historical_yield =
        pending_before_entry * parameters.stability_pool_yield_split / RATE_SCALE;
    assert!(pending_before_entry > 0 && expected_historical_yield > 0);

    let pool = StabilityPoolClient::new(&env, &stability_pool);
    env.set_auths(&[]);
    assert!(pool.try_provide(&late, &LATE_DEPOSIT, &false).is_err());
    provide_with_exact_auth(&env, &stability_pool, &star_usd, &late, LATE_DEPOSIT);
    let entry_resources = env.cost_estimate().resources();
    println!("LUC-02 positive-interest entry resources: {entry_resources:?}");
    assert!(entry_resources.instructions > 0 && entry_resources.mem_bytes > 0);

    assert_eq!(active_pool_client.pending_interest(), 0);
    assert_eq!(pool.depositor(&late).yield_gain, 0);
    assert!(pool.depositor(&honest).yield_gain >= expected_historical_yield - UNIT);

    env.ledger()
        .set_timestamp(env.ledger().timestamp() + ONE_YEAR);
    let pending_before_exit = active_pool_client.pending_interest();
    assert!(pending_before_exit > 0);
    let honest_balance_before = TokenClient::new(&env, &star_usd).balance(&honest);

    env.set_auths(&[]);
    assert!(pool.try_withdraw(&honest, &i128::MAX, &true).is_err());
    assert_eq!(
        withdraw_with_exact_auth(&env, &stability_pool, &honest),
        HONEST_DEPOSIT
    );
    let exit_resources = env.cost_estimate().resources();
    println!("LUC-02 positive-interest exit resources: {exit_resources:?}");
    assert!(exit_resources.instructions > 0 && exit_resources.mem_bytes > 0);

    assert_eq!(active_pool_client.pending_interest(), 0);
    let paid = TokenClient::new(&env, &star_usd).balance(&honest) - honest_balance_before;
    assert!(paid >= HONEST_DEPOSIT + expected_historical_yield - UNIT);
    assert_eq!(pool.depositor(&honest).compounded_deposit, 0);
    assert_eq!(pool.depositor(&honest).yield_gain, 0);
}
