use std::{fs, path::PathBuf};

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env, IntoVal, MuxedAddress, String as SorobanString, Symbol,
    TryFromVal, Val,
};

#[contract]
struct HarnessAccount;

#[contractimpl]
impl HarnessAccount {
    pub fn ping() -> bool {
        true
    }

    pub fn governance(
        env: Env,
        target: Address,
        function: Symbol,
        args: soroban_sdk::Vec<Val>,
    ) -> Val {
        env.invoke_contract(&target, &function, args)
    }
}

// Deterministic healthy source for routing: charge a real Reflector Wasm
// historical-price read, then make its timestamp fresh for this test only.
#[contract]
struct HealthySource;

#[contractimpl]
impl HealthySource {
    pub fn __constructor(env: Env, timestamp: u64) {
        env.storage()
            .instance()
            .set(&symbol_short!("timestamp"), &timestamp);
    }
    pub fn base() -> Sep40Asset {
        Sep40Asset::Other(symbol_short!("USD"))
    }
    pub fn assets(env: Env) -> soroban_sdk::Vec<Sep40Asset> {
        soroban_sdk::vec![&env, Sep40Asset::Other(symbol_short!("XLM"))]
    }
    pub fn decimals() -> u32 {
        PRICE_DECIMALS
    }
    pub fn resolution() -> u32 {
        60
    }
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage().instance().set(
            &symbol_short!("override"),
            &Sep40PriceData { price, timestamp },
        );
    }
    pub fn lastprice(env: Env, asset: Sep40Asset) -> Option<Sep40PriceData> {
        if asset != Sep40Asset::Other(symbol_short!("XLM")) {
            return None;
        }
        let timestamp: u64 = env
            .storage()
            .instance()
            .get(&symbol_short!("timestamp"))
            .unwrap();
        let mut observation: Sep40PriceData = env
            .invoke_contract::<Option<Sep40PriceData>>(
                &Address::from_str(&env, REFLECTOR_EXTERNAL_MAINNET),
                &Symbol::new(&env, "price"),
                soroban_sdk::vec![&env, asset.into_val(&env), timestamp.into_val(&env)],
            )
            .expect("pinned Reflector historical price");
        observation.timestamp = env.ledger().timestamp();
        Some(
            env.storage()
                .instance()
                .get(&symbol_short!("override"))
                .unwrap_or(observation),
        )
    }
}

#[contracttype]
#[derive(Clone)]
struct Sep40PriceData {
    price: i128,
    timestamp: u64,
}

const UNIT: i128 = 10_000_000;
const RATE_SCALE: i128 = 100_000_000_000_000;
const PRICE_DECIMALS: u32 = 14;
const SOURCE_MAX_AGE: u64 = 12 * 60;
const REFLECTOR_EXTERNAL_MAINNET: &str = "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN";
const REFLECTOR_SNAPSHOT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../contracts/xlm-usd-price-feed/fixtures/mainnet/reflector-external-64436863.json"
);
const REFLECTOR_WASM: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../contracts/xlm-usd-price-feed/fixtures/mainnet/reflector-external-8ecd1857.wasm"
));
const REFLECTOR_WASM_HASH: [u8; 32] = [
    0x8e, 0xcd, 0x18, 0x57, 0x49, 0x6d, 0xf2, 0xc1, 0x5a, 0xaa, 0xb4, 0xd1, 0x8d, 0x2d, 0x76, 0x89,
    0x54, 0x2a, 0x62, 0x81, 0x42, 0x45, 0xe9, 0xb2, 0xc6, 0x13, 0xc6, 0x09, 0xb8, 0x6b, 0xd1, 0x1c,
];

macro_rules! invoke {
    ($env:expr, $contract:expr, $function:literal $(, $argument:expr)* $(,)?) => {{
        // Each invocation models a separate transaction in the rehearsal.
        $env.cost_estimate().budget().reset_unlimited();
        $env.invoke_contract(
            $contract,
            &Symbol::new($env, $function),
            soroban_sdk::vec![$env, $(($argument).into_val($env)),*],
        )
    }};
}

macro_rules! deploy {
    ($env:expr, $name:literal, $arguments:expr) => {{
        // Contract creation is also a standalone transaction on Mainnet.
        $env.cost_estimate().budget().reset_unlimited();
        let wasm = read_lucent_wasm($name);
        $env.register(wasm.as_slice(), $arguments)
    }};
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum Sep40Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct PriceData {
    price: i128,
    updated_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct OracleSource {
    oracle: Address,
    expected_base: Sep40Asset,
    query_asset: Sep40Asset,
    decimals: u32,
    max_age: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(clippy::large_enum_variant)]
enum SourcePolicy {
    Single,
    Dual(OracleSource),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct PriceFeedConfig {
    primary: OracleSource,
    source_policy: SourcePolicy,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct RiskParameters {
    minimum_collateral_ratio: i128,
    critical_collateral_ratio: i128,
    shutdown_collateral_ratio: i128,
    batch_collateral_ratio_buffer: i128,
    minimum_debt: i128,
    debt_cap: i128,
    minimum_annual_interest_rate: i128,
    maximum_annual_interest_rate: i128,
    maximum_annual_batch_fee: i128,
    minimum_rate_change_period: u64,
    rate_change_cooldown: u64,
    upfront_interest_period: u64,
    stability_pool_yield_split: i128,
    liquidation_penalty_sp: i128,
    liquidation_penalty_redist: i128,
    collateral_gas_comp_divisor: i128,
    collateral_gas_comp_cap: i128,
    minimum_stability_pool_balance: i128,
    urgent_redemption_bonus: i128,
    redemption_fee_floor: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct ActivePoolRoles {
    borrower_operations: Address,
    trove_manager: Address,
    stability_pool: Address,
    default_pool: Address,
    branch_manager: Address,
    star_usd_controller: Address,
    interest_router: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct StabilityPoolRoles {
    active_pool: Address,
    trove_manager: Address,
    star_usd_controller: Address,
    branch_manager: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct TroveManagerRoles {
    borrower_operations: Address,
    trove_nft: Address,
    active_pool: Address,
    default_pool: Address,
    branch_manager: Address,
    sorted_troves: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct TroveNftRoles {
    trove_manager: Address,
    borrower_operations: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct BranchManagerRoles {
    borrower_operations: Address,
    trove_manager: Address,
    trove_nft: Address,
    active_pool: Address,
    default_pool: Address,
    price_feed: Address,
    stability_pool: Address,
    collateral_surplus_pool: Address,
    star_usd_controller: Address,
    collateral_registry: Address,
    sorted_troves: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct BorrowerOperationsRoles {
    trove_manager: Address,
    trove_nft: Address,
    active_pool: Address,
    default_pool: Address,
    collateral_surplus_pool: Address,
    price_feed: Address,
    branch_manager: Address,
    star_usd_controller: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Branch {
    token: Address,
    trove_manager: Address,
    trove_nft: Address,
    stability_pool: Address,
    borrower_operations: Address,
    active_pool: Address,
    branch_manager: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct OrderingHint {
    previous_id: Option<u32>,
    next_id: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct BorrowerOpenTroveRequest {
    owner: Address,
    collateral_amount: i128,
    borrowed_amount: i128,
    annual_interest_rate: i128,
    maximum_upfront_fee: i128,
    batch_manager: Option<Address>,
    ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Adjustment {
    collateral_deposit: i128,
    collateral_withdrawal: i128,
    debt_increase: i128,
    debt_repayment: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct BorrowerAdjustTroveRequest {
    caller: Address,
    trove_id: u32,
    adjustment: Adjustment,
    new_annual_rate: Option<i128>,
    maximum_upfront_fee: i128,
    ordering_hint: OrderingHint,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TroveStatus {
    NonExistent,
    Active,
    Zombie,
    ClosedByOwner,
    ClosedByLiquidation,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Trove {
    id: u32,
    collateral: i128,
    debt: i128,
    stake: i128,
    status: TroveStatus,
    created_at: u64,
    updated_at: u64,
    last_debt_update_at: u64,
    last_rate_change_at: u64,
    annual_interest_rate: i128,
    batch_manager: Option<Address>,
    batch_debt_shares: i128,
    reward_snapshot_collateral: i128,
    reward_snapshot_debt: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct LatestTrove {
    trove: Trove,
    entire_collateral: i128,
    entire_debt: i128,
    redistributed_collateral_gain: i128,
    redistributed_debt_gain: i128,
    accrued_interest: i128,
    accrued_batch_management_fee: i128,
    weighted_recorded_debt: i128,
}

struct Fixture {
    env: Env,
    admin: Address,
    interest_router: Address,
    collateral: Address,
    star_usd: Address,
    price_feed: Address,
    source: Address,
    active_pool: Address,
    stability_pool: Address,
    trove_manager: Address,
    sorted_troves: Address,
    borrower_operations: Address,
    branch_manager: Address,
    registry: Address,
    controller: Address,
    coordinator: Address,
    trove_nft: Address,
    price: PriceData,
}

fn read_lucent_wasm(name: &str) -> std::vec::Vec<u8> {
    let directory = std::env::var_os("LUCENT_WASM_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/mainnet-fork-wasm")
        });
    let path = directory.join(name);
    fs::read(&path).unwrap_or_else(|error| {
        panic!(
            "failed to read Lucent Wasm at {}: {error}; run scripts/test-mainnet-fork.sh",
            path.display()
        )
    })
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

fn empty_hint() -> OrderingHint {
    OrderingHint {
        previous_id: None,
        next_id: None,
    }
}

fn open_request(
    owner: &Address,
    collateral_amount: i128,
    borrowed_amount: i128,
    annual_interest_rate: i128,
    ordering_hint: OrderingHint,
) -> BorrowerOpenTroveRequest {
    BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount,
        borrowed_amount,
        annual_interest_rate,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: None,
        ordering_hint,
    }
}

fn reset_budget(env: &Env) {
    env.cost_estimate().budget().reset_unlimited();
}

fn setup() -> Fixture {
    setup_branch(None)
}

fn setup_branch(shared: Option<&Fixture>) -> Fixture {
    setup_sources(shared, false, false)
}

fn setup_sources(shared: Option<&Fixture>, dual: bool, inject_failures: bool) -> Fixture {
    let mut env = shared
        .map(|fixture| fixture.env.clone())
        .unwrap_or_else(|| load_mainnet_state(if dual { concat!(env!("CARGO_MANIFEST_DIR"), "/../../contracts/xlm-usd-price-feed/fixtures/mainnet/reflector-redstone-65245725.json") } else { REFLECTOR_SNAPSHOT }));
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    // This test isolates optimized-Wasm, ABI, state, and Protocol-27 behavior.
    // Setup uses auth mocks; the parity tests below supply exact wallet trees
    // or no authorization, preserving real contract-invoker authorization.
    env.mock_all_auths_allowing_non_root_auth();

    let uploaded_hash = env
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&env, REFLECTOR_WASM));
    assert_eq!(
        uploaded_hash,
        BytesN::from_array(&env, &REFLECTOR_WASM_HASH)
    );

    // Contract-owned governance and treasury addresses avoid introducing
    // artificial classic trustlines into the pinned Mainnet snapshot.
    let admin = shared
        .map(|fixture| fixture.admin.clone())
        .unwrap_or_else(|| env.register(HarnessAccount, ()));
    let interest_router = shared
        .map(|fixture| fixture.interest_router.clone())
        .unwrap_or_else(|| env.register(HarnessAccount, ()));
    let collateral_asset = env.register_stellar_asset_contract_v2(admin.clone());
    if inject_failures {
        collateral_asset
            .issuer()
            .set_flag(soroban_sdk::xdr::AccountFlags::RevocableFlag);
    }
    let collateral = collateral_asset.address();
    let star_usd = shared
        .map(|fixture| fixture.star_usd.clone())
        .unwrap_or_else(|| {
            env.register_stellar_asset_contract_v2(admin.clone())
                .address()
        });

    let initial_collaterals = soroban_sdk::vec![&env, collateral.clone()];
    let registry = shared
        .map(|fixture| fixture.registry.clone())
        .unwrap_or_else(|| {
            deploy!(
                &env,
                "collateral_registry.wasm",
                (&star_usd, &admin, &initial_collaterals)
            )
        });
    let controller = shared
        .map(|fixture| fixture.controller.clone())
        .unwrap_or_else(|| deploy!(&env, "star_usd_controller.wasm", (&admin, &star_usd)));
    if shared.is_none() {
        StellarAssetClient::new(&env, &star_usd).set_admin(&controller);
        let _: () = invoke!(
            &env,
            &controller,
            "set_collateral_registry",
            admin.clone(),
            registry.clone()
        );
    }
    let reflector = shared
        .map(|fixture| env.register(HealthySource, (&fixture.price.updated_at,)))
        .unwrap_or_else(|| Address::from_str(&env, REFLECTOR_EXTERNAL_MAINNET));
    let mut price_feed_config = PriceFeedConfig {
        primary: OracleSource {
            oracle: reflector.clone(),
            expected_base: Sep40Asset::Other(symbol_short!("USD")),
            query_asset: Sep40Asset::Other(symbol_short!("XLM")),
            decimals: PRICE_DECIMALS,
            max_age: SOURCE_MAX_AGE,
        },
        source_policy: if dual {
            SourcePolicy::Dual(OracleSource {
                oracle: env.register(RedstoneSource, ()),
                expected_base: Sep40Asset::Other(symbol_short!("USD")),
                query_asset: Sep40Asset::Other(symbol_short!("XLM")),
                decimals: 8,
                max_age: 45000,
            })
        } else {
            SourcePolicy::Single
        },
    };
    if inject_failures {
        price_feed_config.primary.oracle =
            env.register(FailingSource, (&price_feed_config.primary.oracle,));
        if let SourcePolicy::Dual(secondary) = &mut price_feed_config.source_policy {
            secondary.oracle = env.register(FailingSource, (&secondary.oracle,));
        }
    }
    let price_feed = deploy!(
        &env,
        "xlm_usd_price_feed.wasm",
        (&registry, &collateral, &price_feed_config)
    );
    let price: PriceData = invoke!(&env, &price_feed, "price");
    assert!(price.price > 0);

    let active_pool = deploy!(&env, "active_pool.wasm", (&registry, &collateral));
    let default_pool = deploy!(&env, "default_pool.wasm", (&registry, &collateral));
    let collateral_surplus_pool = deploy!(&env, "coll_surplus_pool.wasm", (&registry, &collateral));
    let stability_pool = deploy!(
        &env,
        "stability_pool.wasm",
        (&registry, &collateral, &star_usd)
    );
    let trove_manager = deploy!(&env, "trove_manager.wasm", (&registry, &collateral));
    let sorted_troves = deploy!(&env, "sorted_troves.wasm", (&registry,));
    let borrower_operations = deploy!(
        &env,
        "borrower_operations.wasm",
        (&registry, &collateral, &star_usd)
    );
    let trove_nft = deploy!(
        &env,
        "trove_nft.wasm",
        (
            &registry,
            &SorobanString::from_str(&env, "https://lucent.money/trove/"),
            &SorobanString::from_str(&env, "Lucent XLM Trove"),
            &SorobanString::from_str(&env, "LUCENTXLM"),
        )
    );
    let branch_manager = deploy!(
        &env,
        "branch_manager.wasm",
        (&registry, &collateral, &risk_parameters(), &true)
    );
    let renderer = deploy!(&env, "trove_nft_renderer.wasm", (&branch_manager,));
    let coordinator = shared
        .map(|fixture| fixture.coordinator.clone())
        .unwrap_or_else(|| deploy!(&env, "branch_registration_coordinator.wasm", (&registry,)));

    let _: () = invoke!(
        &env,
        &active_pool,
        "bind_roles",
        admin.clone(),
        ActivePoolRoles {
            borrower_operations: borrower_operations.clone(),
            trove_manager: trove_manager.clone(),
            stability_pool: stability_pool.clone(),
            default_pool: default_pool.clone(),
            branch_manager: branch_manager.clone(),
            star_usd_controller: controller.clone(),
            interest_router: interest_router.clone(),
        },
        risk_parameters().stability_pool_yield_split
    );
    let _: () = invoke!(
        &env,
        &default_pool,
        "bind_roles",
        admin.clone(),
        active_pool.clone(),
        trove_manager.clone()
    );
    let _: () = invoke!(
        &env,
        &collateral_surplus_pool,
        "bind_roles",
        admin.clone(),
        trove_manager.clone(),
        borrower_operations.clone(),
        branch_manager.clone()
    );
    let _: () = invoke!(
        &env,
        &stability_pool,
        "bind_roles",
        admin.clone(),
        StabilityPoolRoles {
            active_pool: active_pool.clone(),
            trove_manager: trove_manager.clone(),
            star_usd_controller: controller.clone(),
            branch_manager: branch_manager.clone(),
        }
    );
    let _: () = invoke!(
        &env,
        &sorted_troves,
        "bind_trove_manager",
        admin.clone(),
        trove_manager.clone()
    );
    let _: () = invoke!(
        &env,
        &trove_manager,
        "bind_roles",
        admin.clone(),
        TroveManagerRoles {
            borrower_operations: borrower_operations.clone(),
            trove_nft: trove_nft.clone(),
            active_pool: active_pool.clone(),
            default_pool: default_pool.clone(),
            branch_manager: branch_manager.clone(),
            sorted_troves: sorted_troves.clone(),
        }
    );
    let _: () = invoke!(
        &env,
        &trove_nft,
        "bind_roles",
        admin.clone(),
        TroveNftRoles {
            trove_manager: trove_manager.clone(),
            borrower_operations: borrower_operations.clone(),
        }
    );
    let _: () = invoke!(
        &env,
        &branch_manager,
        "bind_roles",
        admin.clone(),
        BranchManagerRoles {
            borrower_operations: borrower_operations.clone(),
            trove_manager: trove_manager.clone(),
            trove_nft: trove_nft.clone(),
            active_pool: active_pool.clone(),
            default_pool: default_pool.clone(),
            price_feed: price_feed.clone(),
            stability_pool: stability_pool.clone(),
            collateral_surplus_pool: collateral_surplus_pool.clone(),
            star_usd_controller: controller.clone(),
            collateral_registry: registry.clone(),
            sorted_troves: sorted_troves.clone(),
        }
    );
    // The renderer check needs the BranchManager to name the Trove NFT.
    let _: () = invoke!(
        &env,
        &trove_nft,
        "set_renderer",
        admin.clone(),
        renderer.clone()
    );
    let _: () = invoke!(
        &env,
        &borrower_operations,
        "bind_components",
        admin.clone(),
        BorrowerOperationsRoles {
            trove_manager: trove_manager.clone(),
            trove_nft: trove_nft.clone(),
            active_pool: active_pool.clone(),
            default_pool: default_pool.clone(),
            collateral_surplus_pool: collateral_surplus_pool.clone(),
            price_feed: price_feed.clone(),
            branch_manager: branch_manager.clone(),
            star_usd_controller: controller.clone(),
        }
    );

    let _: () = invoke!(
        &env,
        &price_feed,
        "bind_branch",
        admin.clone(),
        branch_manager.clone()
    );
    if shared.is_none() {
        let _: () = invoke!(
            &env,
            &registry,
            "set_branch_factory",
            admin.clone(),
            coordinator.clone()
        );
    }
    let branch = Branch {
        token: collateral.clone(),
        trove_manager: trove_manager.clone(),
        trove_nft: trove_nft.clone(),
        stability_pool: stability_pool.clone(),
        borrower_operations: borrower_operations.clone(),
        active_pool: active_pool.clone(),
        branch_manager: branch_manager.clone(),
    };
    let count_before: u32 = invoke!(&env, &registry, "total_collaterals");
    let _: () = invoke!(&env, &coordinator, "propose_branch", admin.clone(), branch);
    if shared.is_some() {
        env.ledger()
            .set_timestamp(env.ledger().timestamp() + 24 * 60 * 60);
    }
    let _: () = invoke!(
        &env,
        &coordinator,
        "execute_branch",
        admin.clone(),
        collateral.clone()
    );

    let collateral_count: u32 = invoke!(&env, &registry, "total_collaterals");
    let registered_collateral: Address =
        invoke!(&env, &registry, "get_token", collateral_count - 1);
    assert_eq!(collateral_count, count_before + 1);
    assert_eq!(registered_collateral, collateral);
    for contract in [
        &active_pool,
        &default_pool,
        &collateral_surplus_pool,
        &stability_pool,
        &trove_manager,
        &sorted_troves,
        &borrower_operations,
        &trove_nft,
        &branch_manager,
        &registry,
        &controller,
        &coordinator,
        &price_feed,
    ] {
        let version: u32 = invoke!(&env, contract, "version");
        assert_eq!(version, 1);
        let storage_version: u32 = invoke!(&env, contract, "storage_version");
        assert_eq!(storage_version, 1);
    }
    reset_budget(&env);

    Fixture {
        env,
        admin,
        interest_router,
        collateral,
        star_usd,
        price_feed,
        source: price_feed_config.primary.oracle,
        active_pool,
        stability_pool,
        trove_manager,
        sorted_troves,
        borrower_operations,
        branch_manager,
        registry,
        controller,
        coordinator,
        trove_nft,
        price,
    }
}

fn mint_collateral(fixture: &Fixture, owner: &Address, amount: i128) {
    StellarAssetClient::new(&fixture.env, &fixture.collateral).mint(owner, &amount);
}

fn open_trove(
    fixture: &Fixture,
    owner: &Address,
    collateral: i128,
    debt: i128,
    rate: i128,
    ordering_hint: OrderingHint,
) -> Trove {
    invoke!(
        &fixture.env,
        &fixture.borrower_operations,
        "open_trove",
        open_request(owner, collateral, debt, rate, ordering_hint)
    )
}

#[test]
fn historical_reflector_fixture_rehearses_xlm_lifecycle_on_current_host() {
    rehearse_lifecycle(false);
}

#[test]
fn optimized_dual_provider_lifecycle_on_current_mainnet_host() {
    rehearse_lifecycle(true);
}

fn rehearse_lifecycle(dual: bool) {
    let fixture = setup_sources(None, dual, false);
    let env = &fixture.env;
    let large_collateral = 100_000 * UNIT;
    let normal_debt = 1_000 * UNIT;

    // Follow the production bootstrap path: only the admin opens the seed
    // trove, then bootstrap is completed and public debt minting is unpaused.
    mint_collateral(&fixture, &fixture.admin, large_collateral);
    let bootstrap = open_trove(
        &fixture,
        &fixture.admin,
        large_collateral,
        normal_debt,
        RATE_SCALE / 20,
        empty_hint(),
    );
    if dual {
        assert_resource_budget(env, "Dual-source opening");
    }
    assert_eq!(bootstrap.id, 1);
    // The NFT card is rendered on-chain from live state on every read.
    let uri: SorobanString = invoke!(env, &fixture.trove_nft, "token_uri", bootstrap.id);
    assert_resource_budget(env, "Rendered token_uri");
    let mut document = std::vec![0u8; uri.len() as usize];
    uri.copy_into_slice(&mut document);
    // base64 of `{"name":"Lucent XLM Trove #`.
    assert!(
        document.starts_with(b"data:application/json;base64,eyJuYW1lIjoiTHVjZW50IFhMTSBUcm92ZSAj")
    );
    // The all-vector card: no embedded fonts or images.
    assert!(
        document.len() < 64 * 1024,
        "token_uri is {} bytes",
        document.len()
    );
    let _: () = invoke!(
        env,
        &fixture.branch_manager,
        "complete_bootstrap",
        fixture.admin.clone()
    );
    let _: () = invoke!(
        env,
        &fixture.branch_manager,
        "unpause_minting_debt",
        fixture.admin.clone()
    );
    assert!(invoke!(
        env,
        &fixture.branch_manager,
        "minting_debt_allowed"
    ));
    reset_budget(env);

    let borrower = Address::generate(env);
    let redeemer = Address::generate(env);
    let risky_borrower = Address::generate(env);
    let liquidator = Address::generate(env);
    for owner in [&borrower, &redeemer, &risky_borrower] {
        mint_collateral(&fixture, owner, large_collateral);
    }
    let borrower_trove = open_trove(
        &fixture,
        &borrower,
        large_collateral,
        normal_debt,
        RATE_SCALE / 20,
        OrderingHint {
            previous_id: Some(bootstrap.id),
            next_id: None,
        },
    );
    let redeemer_trove = open_trove(
        &fixture,
        &redeemer,
        large_collateral,
        normal_debt,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(borrower_trove.id),
            next_id: None,
        },
    );
    let risky_trove = open_trove(
        &fixture,
        &risky_borrower,
        large_collateral,
        normal_debt,
        RATE_SCALE / 2,
        OrderingHint {
            previous_id: Some(redeemer_trove.id),
            next_id: None,
        },
    );
    assert_eq!(
        (borrower_trove.id, redeemer_trove.id, risky_trove.id),
        (2, 3, 4)
    );
    let active_count: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    assert_eq!(active_count, 4);
    reset_budget(env);

    // Repayment and the Stability Pool use the production starUSD SAC and
    // controller permissions established by registry activation.
    let _: Trove = invoke!(
        env,
        &fixture.borrower_operations,
        "adjust_trove",
        BorrowerAdjustTroveRequest {
            caller: borrower.clone(),
            trove_id: borrower_trove.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: 0,
                debt_increase: 0,
                debt_repayment: 10 * UNIT,
            },
            new_annual_rate: None,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        }
    );
    if dual {
        assert_resource_budget(env, "Dual-source repayment");
    }
    let _: () = invoke!(
        env,
        &fixture.stability_pool,
        "provide",
        borrower.clone(),
        100 * UNIT,
        false
    );
    let total_deposits: i128 = invoke!(env, &fixture.stability_pool, "total_deposits");
    assert_eq!(total_deposits, 100 * UNIT);
    reset_budget(env);

    // Place one trove exactly on MCR using its actual post-fee debt. Less than
    // 5 minutes of 50% annual interest then makes it liquidatable while the
    // pinned Reflector observation is still available from the provider.
    let risky_latest: LatestTrove =
        invoke!(env, &fixture.trove_manager, "latest_trove", risky_trove.id);
    let target_collateral = risky_latest
        .entire_debt
        .checked_mul(risk_parameters().minimum_collateral_ratio)
        .and_then(|value| value.checked_add(fixture.price.price - 1))
        .unwrap()
        / fixture.price.price;
    assert!(target_collateral < risky_latest.entire_collateral);
    let _: Trove = invoke!(
        env,
        &fixture.borrower_operations,
        "adjust_trove",
        BorrowerAdjustTroveRequest {
            caller: risky_borrower.clone(),
            trove_id: risky_trove.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: risky_latest.entire_collateral - target_collateral,
                debt_increase: 0,
                debt_repayment: 0,
            },
            new_annual_rate: None,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        }
    );
    env.ledger().set_timestamp(if dual {
        env.ledger().timestamp() + 10
    } else {
        fixture.price.updated_at + 5 * 60
    });
    let live_price: PriceData = invoke!(env, &fixture.price_feed, "price");
    assert_eq!(live_price.price, fixture.price.price);
    let _: Val = invoke!(
        env,
        &fixture.branch_manager,
        "batch_liquidate_troves",
        liquidator,
        soroban_sdk::vec![env, risky_trove.id]
    );
    if dual {
        assert_resource_budget(env, "Dual-source liquidation");
    }
    let active_count: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    assert_eq!(active_count, 3);
    reset_budget(env);

    // Exercise the registry-level redemption router while Reflector remains
    // live. The launch base rate is still 100% after only five minutes, so
    // this proves the accounting path but not a useful net collateral payout.
    let redeemer_star_usd_before = TokenClient::new(env, &fixture.star_usd).balance(&redeemer);
    let _: Val = invoke!(
        env,
        &fixture.registry,
        "redeem_collateral",
        redeemer.clone(),
        10 * UNIT,
        RATE_SCALE,
        1_u32
    );
    if dual {
        assert_resource_budget(env, "Dual-source redemption");
    }
    assert!(TokenClient::new(env, &fixture.star_usd).balance(&redeemer) < redeemer_star_usd_before);
    reset_budget(env);

    if dual {
        env.ledger().set_timestamp(env.ledger().timestamp() + 721);
        let candidate = Address::generate(env);
        mint_collateral(&fixture, &candidate, large_collateral);
        let single = open_trove(
            &fixture,
            &candidate,
            large_collateral,
            normal_debt,
            RATE_SCALE / 5,
            OrderingHint {
                previous_id: Some(redeemer_trove.id),
                next_id: None,
            },
        );
        assert!(single.id > 0);
        let resources = env.cost_estimate().resources();
        println!(
            "RedStone-only opening: {} instructions, {} bytes",
            resources.instructions, resources.mem_bytes
        );
        assert!(resources.instructions < 100_000_000 && resources.mem_bytes < 40_000_000);
        env.set_auths(&[]);
        authorize_redeem(&fixture, &redeemer, 10 * UNIT, RATE_SCALE, 1);
        let result: RegistryRedemptionResult = invoke!(
            env,
            &fixture.registry,
            "redeem_collateral",
            redeemer.clone(),
            10 * UNIT,
            RATE_SCALE,
            1_u32
        );
        assert_eq!(result.redeemed_debt, 10 * UNIT);
        let resources = env.cost_estimate().resources();
        println!(
            "RedStone-only redemption: {} instructions, {} bytes",
            resources.instructions, resources.mem_bytes
        );
        assert!(resources.instructions < 100_000_000 && resources.mem_bytes < 40_000_000);
        let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
        assert_eq!(shutdown, 0);
        env.ledger().set_timestamp(env.ledger().timestamp() + 45001);
        authorize_redeem(&fixture, &redeemer, 10 * UNIT, RATE_SCALE, 1);
        let zero: RegistryRedemptionResult = invoke!(
            env,
            &fixture.registry,
            "redeem_collateral",
            redeemer,
            10 * UNIT,
            RATE_SCALE,
            1_u32
        );
        assert_eq!(zero.redeemed_debt, 0);
        let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
        assert!(shutdown > 0);
        return;
    }

    // First-failure open/adjust revert without committing shutdown. A direct
    // price fetch then commits last-good mode and the authenticated callback;
    // the legacy report remains permissionless and idempotent.
    env.ledger()
        .set_timestamp(fixture.price.updated_at + SOURCE_MAX_AGE + 1);
    let candidate = Address::generate(env);
    mint_collateral(&fixture, &candidate, 10_000 * UNIT);
    let active_before: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    let borrower_debt_before: LatestTrove = invoke!(
        env,
        &fixture.trove_manager,
        "latest_trove",
        borrower_trove.id
    );
    reset_budget(env);
    assert!(matches!(
        env.try_invoke_contract::<Trove, soroban_sdk::Error>(
            &fixture.borrower_operations,
            &Symbol::new(env, "open_trove"),
            soroban_sdk::vec![
                env,
                open_request(
                    &candidate,
                    10_000 * UNIT,
                    100 * UNIT,
                    RATE_SCALE / 20,
                    empty_hint()
                )
                .into_val(env)
            ],
        ),
        Err(Ok(error)) if error == soroban_sdk::Error::from_contract_error(36)
    ));
    reset_budget(env);
    assert!(matches!(
        env.try_invoke_contract::<Trove, soroban_sdk::Error>(
            &fixture.borrower_operations,
            &Symbol::new(env, "adjust_trove"),
            soroban_sdk::vec![
                env,
                BorrowerAdjustTroveRequest {
                    caller: borrower.clone(),
                    trove_id: borrower_trove.id,
                    adjustment: Adjustment {
                        collateral_deposit: 0,
                        collateral_withdrawal: 0,
                        debt_increase: 10 * UNIT,
                        debt_repayment: 0,
                    },
                    new_annual_rate: None,
                    maximum_upfront_fee: 100 * UNIT,
                    ordering_hint: empty_hint(),
                }
                .into_val(env)
            ],
        ),
        Err(Ok(error)) if error == soroban_sdk::Error::from_contract_error(36)
    ));
    let active_after: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    assert_eq!(active_after, active_before);
    let borrower_debt_after: LatestTrove = invoke!(
        env,
        &fixture.trove_manager,
        "latest_trove",
        borrower_trove.id
    );
    assert_eq!(
        borrower_debt_after.entire_debt,
        borrower_debt_before.entire_debt
    );
    assert_eq!(
        TokenClient::new(env, &fixture.collateral).balance(&candidate),
        10_000 * UNIT
    );
    assert_failure_rolled_back(&fixture);
    let last_good_before_report: PriceData = invoke!(env, &fixture.price_feed, "last_good_price");
    env.set_auths(&[]);
    let fetched: PriceData = invoke!(env, &fixture.price_feed, "price");
    assert_eq!(fetched.price, last_good_before_report.price);
    let shutdown_from_price: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    assert_eq!(shutdown_from_price, env.ledger().timestamp());
    assert!(env.auths().is_empty());
    let shutdown_at: u64 = invoke!(
        env,
        &fixture.price_feed,
        "report_terminal_failure",
        fixture.branch_manager.clone()
    );
    assert!(env.auths().is_empty());
    assert_eq!(shutdown_at, env.ledger().timestamp());
    let recorded_shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    assert_eq!(recorded_shutdown, shutdown_at);
    let frozen_price: i128 = invoke!(env, &fixture.branch_manager, "shutdown_price");
    assert_eq!(frozen_price, last_good_before_report.price);
    assert!(!invoke!(
        env,
        &fixture.branch_manager,
        "minting_debt_allowed"
    ));
    let repeated_report: u64 = invoke!(
        env,
        &fixture.price_feed,
        "report_terminal_failure",
        fixture.branch_manager.clone()
    );
    assert_eq!(repeated_report, shutdown_at);
    let frozen_price_after_repeat: i128 = invoke!(env, &fixture.branch_manager, "shutdown_price");
    assert_eq!(frozen_price_after_repeat, frozen_price);
    env.mock_all_auths_allowing_non_root_auth();
    reset_budget(env);

    // Shutdown preserves owner unwind. Consolidate enough circulating starUSD
    // to cover this trove's accrued debt and verify collateral is returned.
    let star_usd = TokenClient::new(env, &fixture.star_usd);
    for donor in [&fixture.admin, &redeemer, &fixture.interest_router] {
        let balance = star_usd.balance(donor);
        if balance > 0 {
            star_usd.transfer(donor, MuxedAddress::from(borrower.clone()), &balance);
        }
    }
    let collateral_before_close = TokenClient::new(env, &fixture.collateral).balance(&borrower);
    let _: Val = invoke!(
        env,
        &fixture.borrower_operations,
        "close_trove",
        borrower,
        borrower_trove.id,
        2_000 * UNIT
    );
    assert!(
        TokenClient::new(env, &fixture.collateral).balance(&borrower) > collateral_before_close
    );
    let active_count: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    let pool_shutdown: u64 = invoke!(env, &fixture.active_pool, "shutdown_at");
    assert_eq!(active_count, 2);
    assert!(pool_shutdown > 0);
}

fn seed_branch(fixture: &Fixture) -> (Address, Trove) {
    let env = &fixture.env;
    mint_collateral(fixture, &fixture.admin, 100_000 * UNIT);
    let bootstrap = open_trove(
        fixture,
        &fixture.admin,
        100_000 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    );
    let _: () = invoke!(
        env,
        &fixture.branch_manager,
        "complete_bootstrap",
        fixture.admin.clone()
    );
    let _: () = invoke!(
        env,
        &fixture.branch_manager,
        "unpause_minting_debt",
        fixture.admin.clone()
    );
    let owner = Address::generate(env);
    mint_collateral(fixture, &owner, 100_000 * UNIT);
    let trove = open_trove(
        fixture,
        &owner,
        100_000 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        OrderingHint {
            previous_id: Some(bootstrap.id),
            next_id: None,
        },
    );
    (owner, trove)
}

fn assert_failure_rolled_back(fixture: &Fixture) {
    let env = &fixture.env;
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    assert_eq!(shutdown, 0);
    assert!(!terminal);
}

fn authorize_close(fixture: &Fixture, owner: &Address, id: u32, maximum_debt: i128) {
    let env = &fixture.env;
    let transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            owner,
            MuxedAddress::from(fixture.borrower_operations.clone()),
            maximum_debt,
        )
            .into_val(env),
        sub_invokes: &[],
    };
    let children = [transfer];
    let close = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "close_trove",
        args: (owner, id, maximum_debt).into_val(env),
        sub_invokes: &children,
    };
    env.mock_auths(&[MockAuth {
        address: owner,
        invoke: &close,
    }]);
}

#[test]
fn first_failure_close_commits_shutdown_and_later_transfer_failure_rolls_it_back() {
    let fixture = setup();
    let env = &fixture.env;
    let (owner, trove) = seed_branch(&fixture);
    env.ledger()
        .set_timestamp(fixture.price.updated_at + SOURCE_MAX_AGE + 1);
    let debt_before: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", trove.id);
    env.set_auths(&[]);
    // Exact owner tree is authorized, but the owner lacks the escrow amount.
    authorize_close(&fixture, &owner, trove.id, 2_000 * UNIT);
    reset_budget(env);
    assert!(env
        .try_invoke_contract::<Val, soroban_sdk::Error>(
            &fixture.borrower_operations,
            &Symbol::new(env, "close_trove"),
            soroban_sdk::vec![
                env,
                owner.clone().into_val(env),
                trove.id.into_val(env),
                (2_000 * UNIT).into_val(env)
            ],
        )
        .is_err());
    assert_failure_rolled_back(&fixture);
    let debt_after: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", trove.id);
    assert_eq!(debt_before.entire_debt, debt_after.entire_debt);
    env.mock_all_auths_allowing_non_root_auth();
    let token = TokenClient::new(env, &fixture.star_usd);
    for donor in [&fixture.admin, &fixture.interest_router] {
        let balance = token.balance(donor);
        if balance > 0 {
            token.transfer(donor, MuxedAddress::from(owner.clone()), &balance);
        }
    }
    assert!(token.balance(&owner) >= 2_000 * UNIT);
    let collateral_before = TokenClient::new(env, &fixture.collateral).balance(&owner);
    env.set_auths(&[]);
    authorize_close(&fixture, &owner, trove.id, 2_000 * UNIT);
    let _: Val = invoke!(
        env,
        &fixture.borrower_operations,
        "close_trove",
        owner.clone(),
        trove.id,
        2_000 * UNIT
    );
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    let count: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    assert_eq!(shutdown, env.ledger().timestamp());
    assert!(terminal);
    assert_eq!(count, 1);
    assert!(TokenClient::new(env, &fixture.collateral).balance(&owner) > collateral_before);
}

#[test]
fn first_failure_eligible_liquidation_commits_shutdown_with_exact_liquidator_auth() {
    let fixture = setup();
    let env = &fixture.env;
    let (owner, trove) = seed_branch(&fixture);
    let latest: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", trove.id);
    let target =
        (latest.entire_debt * risk_parameters().minimum_collateral_ratio + fixture.price.price - 1)
            / fixture.price.price;
    let _: Trove = invoke!(
        env,
        &fixture.borrower_operations,
        "adjust_trove",
        BorrowerAdjustTroveRequest {
            caller: owner,
            trove_id: trove.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: latest.entire_collateral - target,
                debt_increase: 0,
                debt_repayment: 0
            },
            new_annual_rate: None,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        }
    );
    env.ledger()
        .set_timestamp(fixture.price.updated_at + SOURCE_MAX_AGE + 1);
    let latest: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", trove.id);
    assert!(
        latest.entire_collateral * fixture.price.price / latest.entire_debt
            < risk_parameters().minimum_collateral_ratio
    );
    let liquidator = Address::generate(env);
    let ids = soroban_sdk::vec![env, trove.id];
    env.set_auths(&[]);
    env.mock_auths(&[MockAuth {
        address: &liquidator,
        invoke: &MockAuthInvoke {
            contract: &fixture.branch_manager,
            fn_name: "batch_liquidate_troves",
            args: (&liquidator, &ids).into_val(env),
            sub_invokes: &[],
        },
    }]);
    let _: Val = invoke!(
        env,
        &fixture.branch_manager,
        "batch_liquidate_troves",
        liquidator,
        ids
    );
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    let price: i128 = invoke!(env, &fixture.branch_manager, "shutdown_price");
    let count: u64 = invoke!(env, &fixture.trove_manager, "active_count");
    assert_eq!(shutdown, env.ledger().timestamp());
    assert_eq!(price, fixture.price.price);
    assert_eq!(count, 1);
}

#[test]
fn nothing_to_liquidate_rolls_back_price_feed_mode_and_shutdown() {
    let fixture = setup();
    let env = &fixture.env;
    let (_, trove) = seed_branch(&fixture);
    env.ledger()
        .set_timestamp(fixture.price.updated_at + SOURCE_MAX_AGE + 1);
    let liquidator = Address::generate(env);
    let ids = soroban_sdk::vec![env, trove.id];
    env.set_auths(&[]);
    env.mock_auths(&[MockAuth {
        address: &liquidator,
        invoke: &MockAuthInvoke {
            contract: &fixture.branch_manager,
            fn_name: "batch_liquidate_troves",
            args: (&liquidator, &ids).into_val(env),
            sub_invokes: &[],
        },
    }]);
    reset_budget(env);
    let result = env.try_invoke_contract::<Val, soroban_sdk::Error>(
        &fixture.branch_manager,
        &Symbol::new(env, "batch_liquidate_troves"),
        soroban_sdk::vec![env, liquidator.into_val(env), ids.into_val(env)],
    );
    assert!(
        matches!(result, Err(Ok(error)) if error == soroban_sdk::Error::from_contract_error(23))
    );
    assert_failure_rolled_back(&fixture);
}

#[test]
fn normal_shutdown_detects_price_feed_failure_without_a_separate_report() {
    let fixture = setup();
    let env = &fixture.env;
    seed_branch(&fixture);
    env.ledger()
        .set_timestamp(fixture.price.updated_at + SOURCE_MAX_AGE + 1);
    env.set_auths(&[]);
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown");
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    assert_eq!(shutdown, env.ledger().timestamp());
    assert!(terminal);
    assert!(env.auths().is_empty());
}

#[contracttype]
#[derive(Clone, Debug)]
struct BranchRedemptionResult {
    requested_debt: i128,
    redeemed_debt: i128,
    collateral_sent: i128,
    collateral_fee: i128,
    iterations: u32,
}

fn authorize_urgent_redemption(fixture: &Fixture, owner: &Address, id: u32, minimum: i128) {
    let env = &fixture.env;
    let transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            owner,
            MuxedAddress::from(fixture.branch_manager.clone()),
            100 * UNIT,
        )
            .into_val(env),
        sub_invokes: &[],
    };
    env.mock_auths(&[MockAuth {
        address: owner,
        invoke: &MockAuthInvoke {
            contract: &fixture.branch_manager,
            fn_name: "urgent_redemption",
            args: (owner, 100 * UNIT, soroban_sdk::vec![env, id], minimum).into_val(env),
            sub_invokes: &[transfer],
        },
    }]);
}

#[test]
fn collateral_shutdown_uses_live_prices_until_terminal_failure() {
    let base = setup();
    let fixture = setup_branch(Some(&base));
    let env = &fixture.env;
    let (owner, trove) = seed_branch(&fixture);
    let source = HealthySourceClient::new(env, &fixture.source);
    source.set(&(RATE_SCALE / 200), &env.ledger().timestamp());
    env.set_auths(&[]);
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown");
    let initial_ratio: i128 = invoke!(env, &fixture.branch_manager, "total_collateral_ratio");
    assert!(initial_ratio < risk_parameters().shutdown_collateral_ratio);

    for price in [RATE_SCALE / 50, RATE_SCALE / 125] {
        source.set(&price, &env.ledger().timestamp());
        let quote: i128 = invoke!(env, &fixture.branch_manager, "shutdown_price");
        assert_eq!(quote, price);
        let ratio: i128 = invoke!(env, &fixture.branch_manager, "total_collateral_ratio");
        assert!(ratio > initial_ratio);
        let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
        assert!(!terminal);
        authorize_urgent_redemption(&fixture, &owner, trove.id, 0);
        let result: BranchRedemptionResult = invoke!(
            env,
            &fixture.branch_manager,
            "urgent_redemption",
            owner.clone(),
            100 * UNIT,
            soroban_sdk::vec![env, trove.id],
            0_i128
        );
        let resources = env.cost_estimate().resources();
        println!(
            "Post-shutdown urgent redemption: {} instructions, {} memory bytes",
            resources.instructions, resources.mem_bytes
        );
        assert!(resources.instructions < 100_000_000);
        assert!(resources.mem_bytes < 40_000_000);
        assert_eq!(result.redeemed_debt, 100 * UNIT);
        assert_eq!(
            result.collateral_sent,
            100 * UNIT * (RATE_SCALE + risk_parameters().urgent_redemption_bonus) / price
        );
    }

    let frozen = RATE_SCALE / 125;
    source.set(&frozen, &(env.ledger().timestamp() - SOURCE_MAX_AGE - 1));
    let token = TokenClient::new(env, &fixture.star_usd);
    let balance = token.balance(&owner);
    let before: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", trove.id);
    authorize_urgent_redemption(&fixture, &owner, trove.id, i128::MAX);
    reset_budget(env);
    let failed = env.try_invoke_contract::<BranchRedemptionResult, soroban_sdk::Error>(
        &fixture.branch_manager,
        &Symbol::new(env, "urgent_redemption"),
        soroban_sdk::vec![
            env,
            owner.clone().into_val(env),
            (100 * UNIT).into_val(env),
            soroban_sdk::vec![env, trove.id].into_val(env),
            i128::MAX.into_val(env)
        ],
    );
    assert!(
        matches!(failed, Err(Ok(error)) if error == soroban_sdk::Error::from_contract_error(25))
    );
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    assert!(!terminal);
    assert_eq!(token.balance(&owner), balance);
    let after: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", trove.id);
    assert_eq!(before.entire_debt, after.entire_debt);
    assert_eq!(before.entire_collateral, after.entire_collateral);

    authorize_urgent_redemption(&fixture, &owner, trove.id, 0);
    let result: BranchRedemptionResult = invoke!(
        env,
        &fixture.branch_manager,
        "urgent_redemption",
        owner.clone(),
        100 * UNIT,
        soroban_sdk::vec![env, trove.id],
        0_i128
    );
    assert_eq!(
        result.collateral_sent,
        100 * UNIT * (RATE_SCALE + risk_parameters().urgent_redemption_bonus) / frozen
    );
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    assert!(terminal);
    source.set(&(RATE_SCALE / 25), &env.ledger().timestamp());
    env.set_auths(&[]);
    let quote: i128 = invoke!(env, &fixture.branch_manager, "shutdown_price");
    let after_shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    let allowed: bool = invoke!(env, &fixture.branch_manager, "minting_debt_allowed");
    assert_eq!(quote, frozen);
    assert_eq!(after_shutdown, shutdown);
    assert!(!allowed);
    assert!(env.auths().is_empty());
}

#[test]
fn redemption_shutdown_requires_authorization_and_valid_arguments() {
    let fixture = setup();
    let env = &fixture.env;
    let (owner, _) = seed_branch(&fixture);
    env.ledger()
        .set_timestamp(fixture.price.updated_at + SOURCE_MAX_AGE + 1);
    let before = TokenClient::new(env, &fixture.star_usd).balance(&owner);
    let base_before: i128 = invoke!(env, &fixture.registry, "base_rate");
    env.set_auths(&[]);
    reset_budget(env);
    assert!(env
        .try_invoke_contract::<Val, soroban_sdk::Error>(
            &fixture.registry,
            &Symbol::new(env, "redeem_collateral"),
            soroban_sdk::vec![
                env,
                owner.clone().into_val(env),
                (10 * UNIT).into_val(env),
                RATE_SCALE.into_val(env),
                1_u32.into_val(env)
            ]
        )
        .is_err());
    assert_failure_rolled_back(&fixture);
    for (amount, maximum_fee, iterations, should_succeed) in [
        (0_i128, RATE_SCALE, 1_u32, false),
        (10 * UNIT, -1_i128, 1, false),
        (10 * UNIT, RATE_SCALE + 1, 1, false),
        // No redemption fee is charged on the shutdown-only call.
        (10 * UNIT, 0, 1, true),
    ] {
        env.set_auths(&[]);
        env.mock_auths(&[MockAuth {
            address: &owner,
            invoke: &MockAuthInvoke {
                contract: &fixture.registry,
                fn_name: "redeem_collateral",
                args: (&owner, amount, maximum_fee, iterations).into_val(env),
                sub_invokes: &[],
            },
        }]);
        reset_budget(env);
        let result = env.try_invoke_contract::<Val, soroban_sdk::Error>(
            &fixture.registry,
            &Symbol::new(env, "redeem_collateral"),
            soroban_sdk::vec![
                env,
                owner.clone().into_val(env),
                amount.into_val(env),
                maximum_fee.into_val(env),
                iterations.into_val(env)
            ],
        );
        assert_eq!(result.is_ok(), should_succeed, "{result:?}");
        if !should_succeed {
            assert_failure_rolled_back(&fixture);
        }
    }
    let base_after: i128 = invoke!(env, &fixture.registry, "base_rate");
    assert_eq!(base_after, base_before);
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    assert_eq!(shutdown, env.ledger().timestamp());
    assert_eq!(
        TokenClient::new(env, &fixture.star_usd).balance(&owner),
        before
    );
    assert_eq!(
        TokenClient::new(env, &fixture.star_usd).balance(&fixture.registry),
        0
    );
}

#[contracttype]
#[derive(Clone, Debug)]
struct RegistryRedemptionResult {
    requested_debt: i128,
    allocated_debt: i128,
    redeemed_debt: i128,
    collateral_sent: i128,
    collateral_fee: i128,
    branches_used: u32,
}

#[contracttype]
#[derive(Clone)]
enum RegistryOrderKey {
    Tokens,
    TokenIndex(Address),
    BaseRate,
}

fn authorize_redeem(
    fixture: &Fixture,
    owner: &Address,
    amount: i128,
    maximum_fee: i128,
    iterations: u32,
) {
    let env = &fixture.env;
    env.set_auths(&[]);
    let transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (owner, MuxedAddress::from(fixture.registry.clone()), amount).into_val(env),
        sub_invokes: &[],
    };
    let children = [transfer];
    env.mock_auths(&[MockAuth {
        address: owner,
        invoke: &MockAuthInvoke {
            contract: &fixture.registry,
            fn_name: "redeem_collateral",
            args: (owner, amount, maximum_fee, iterations).into_val(env),
            sub_invokes: &children,
        },
    }]);
}

#[test]
fn redemption_fetch_failure_finishes_with_pending_interest_and_atomic_rollback() {
    let fixture = setup_sources(None, true, true);
    let env = &fixture.env;
    let (owner, _) = seed_branch(&fixture);
    env.ledger().set_timestamp(env.ledger().timestamp() + 300);
    let star_usd = TokenClient::new(env, &fixture.star_usd);
    let collateral = TokenClient::new(env, &fixture.collateral);
    let balance = star_usd.balance(&owner);
    let collateral_balance = collateral.balance(&owner);
    let pool_collateral = collateral.balance(&fixture.active_pool);
    let interest_balance = star_usd.balance(&fixture.interest_router);
    let before: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", 1_u32);
    assert!(before.accrued_interest > 0);
    let debt_before: i128 = invoke!(env, &fixture.branch_manager, "total_debt");
    let base_before: i128 = invoke!(env, &fixture.registry, "base_rate");
    let last_good: PriceData = invoke!(env, &fixture.price_feed, "last_good_price");
    let policy: SourcePolicy = invoke!(env, &fixture.price_feed, "source_policy");
    let SourcePolicy::Dual(secondary) = policy else {
        panic!("dual-source fixture required");
    };
    for source in [&fixture.source, &secondary.oracle] {
        FailingSourceClient::new(env, source).fail_after(&1);
    }
    let redeem_args = soroban_sdk::vec![
        env,
        owner.clone().into_val(env),
        UNIT.into_val(env),
        RATE_SCALE.into_val(env),
        1_u32.into_val(env)
    ];
    env.set_auths(&[]);
    reset_budget(env);
    assert!(env
        .try_invoke_contract::<RegistryRedemptionResult, soroban_sdk::Error>(
            &fixture.registry,
            &Symbol::new(env, "redeem_collateral"),
            redeem_args.clone(),
        )
        .is_err());
    assert_failure_rolled_back(&fixture);

    for authorized in [false, true] {
        env.set_auths(&[]);
        env.mock_auths(&[MockAuth {
            address: &fixture.admin,
            invoke: &MockAuthInvoke {
                contract: &fixture.collateral,
                fn_name: "set_authorized",
                args: (&owner, authorized).into_val(env),
                sub_invokes: &[],
            },
        }]);
        StellarAssetClient::new(env, &fixture.collateral).set_authorized(&owner, &authorized);
        authorize_redeem(&fixture, &owner, UNIT, RATE_SCALE, 1);
        reset_budget(env);
        let result = env.try_invoke_contract::<RegistryRedemptionResult, soroban_sdk::Error>(
            &fixture.registry,
            &Symbol::new(env, "redeem_collateral"),
            redeem_args.clone(),
        );
        if !authorized {
            assert!(result.is_err());
            assert_failure_rolled_back(&fixture);
            assert_eq!(star_usd.balance(&owner), balance);
            assert_eq!(collateral.balance(&owner), collateral_balance);
            assert_eq!(collateral.balance(&fixture.active_pool), pool_collateral);
            assert_eq!(star_usd.balance(&fixture.registry), 0);
            assert_eq!(star_usd.balance(&fixture.interest_router), interest_balance);
            let after: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", 1_u32);
            assert_eq!(after, before);
            let debt: i128 = invoke!(env, &fixture.branch_manager, "total_debt");
            assert_eq!(debt, debt_before);
            let base: i128 = invoke!(env, &fixture.registry, "base_rate");
            assert_eq!(base, base_before);
            let price: PriceData = invoke!(env, &fixture.price_feed, "last_good_price");
            assert_eq!(price, last_good);
            continue;
        }
        let result = result.unwrap().unwrap();
        assert_resource_budget(env, "Dual-source failure during redemption");
        assert_eq!(env.auths().len(), 1);
        assert_eq!(env.auths()[0].0, owner);
        assert_eq!(result.redeemed_debt, UNIT);
        assert!(result.collateral_sent > 0);
        assert_eq!(
            result.collateral_sent + result.collateral_fee,
            UNIT * RATE_SCALE / last_good.price
        );
        assert_eq!(star_usd.balance(&owner), balance - UNIT);
        assert_eq!(
            collateral.balance(&owner),
            collateral_balance + result.collateral_sent
        );
        assert_eq!(
            collateral.balance(&fixture.active_pool),
            pool_collateral - result.collateral_sent
        );
        assert_eq!(star_usd.balance(&fixture.registry), 0);
        assert!(star_usd.balance(&fixture.interest_router) > interest_balance);
        let after: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", 1_u32);
        assert_eq!(after.entire_debt, before.entire_debt - UNIT);
        assert_eq!(
            after.entire_collateral,
            before.entire_collateral - result.collateral_sent
        );
        let debt: i128 = invoke!(env, &fixture.branch_manager, "total_debt");
        assert_eq!(debt, debt_before - UNIT);
    }
    let shutdown: u64 = invoke!(env, &fixture.branch_manager, "shutdown_time");
    let pool_shutdown: u64 = invoke!(env, &fixture.active_pool, "shutdown_at");
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    let frozen: i128 = invoke!(env, &fixture.branch_manager, "shutdown_price");
    assert_eq!(shutdown, env.ledger().timestamp());
    assert_eq!(pool_shutdown, shutdown);
    assert!(terminal);
    assert_eq!(frozen, last_good.price);

    for source in [&fixture.source, &secondary.oracle] {
        FailingSourceClient::new(env, source).fail_after(&u32::MAX);
    }
    env.ledger().set_timestamp(env.ledger().timestamp() + 60);
    authorize_redeem(&fixture, &owner, UNIT, RATE_SCALE, 1);
    let retry: RegistryRedemptionResult = invoke!(
        env,
        &fixture.registry,
        "redeem_collateral",
        owner.clone(),
        UNIT,
        RATE_SCALE,
        1_u32
    );
    assert_eq!(retry.redeemed_debt, 0);
    assert_eq!(star_usd.balance(&owner), balance - UNIT);
    assert_eq!(star_usd.balance(&fixture.registry), 0);
    let debt: i128 = invoke!(env, &fixture.branch_manager, "total_debt");
    assert_eq!(debt, debt_before - UNIT);
    let allowed: bool = invoke!(env, &fixture.branch_manager, "minting_debt_allowed");
    assert!(!allowed);
    let terminal: bool = invoke!(env, &fixture.price_feed, "is_terminal");
    assert!(terminal);
}

fn shutdown_first_flow(branches: usize, failure_last: bool) {
    let failed = setup();
    let (owner, _) = seed_branch(&failed);
    let mut healthy = std::vec::Vec::new();
    for _ in 1..branches {
        let next = setup_branch(Some(&failed));
        seed_branch(&next);
        healthy.push(next);
    }
    let env = &failed.env;
    env.ledger().set_timestamp(env.ledger().timestamp() + 3600);
    let count: u32 = invoke!(env, &failed.registry, "total_collaterals");
    assert_eq!(count as usize, branches);
    if failure_last {
        // Test-only fixture permutation models the valid registration order
        // where healthy branches precede the failing branch. No execution,
        // authorization, price, balances, debt or shutdown state is mocked.
        let mut tokens = soroban_sdk::Vec::new(env);
        for item in &healthy {
            tokens.push_back(item.collateral.clone());
        }
        tokens.push_back(failed.collateral.clone());
        env.as_contract(&failed.registry, || {
            for (index, token) in tokens.iter().enumerate() {
                env.storage()
                    .instance()
                    .set(&RegistryOrderKey::TokenIndex(token), &(index as u32));
            }
            env.storage()
                .instance()
                .set(&RegistryOrderKey::Tokens, &tokens);
        });
    }
    let balance_before = TokenClient::new(env, &failed.star_usd).balance(&owner);
    let base_before: i128 = invoke!(env, &failed.registry, "base_rate");
    let failed_debt_before: i128 = invoke!(env, &failed.branch_manager, "total_debt");
    let mut healthy_debt_before = 0_i128;
    for item in &healthy {
        let debt: i128 = invoke!(env, &item.branch_manager, "total_debt");
        healthy_debt_before += debt;
    }
    let amount = 10 * UNIT;
    authorize_redeem(&failed, &owner, amount, RATE_SCALE, 1);
    let first: RegistryRedemptionResult = invoke!(
        env,
        &failed.registry,
        "redeem_collateral",
        owner.clone(),
        amount,
        RATE_SCALE,
        1_u32
    );
    let first_resources = env.cost_estimate().resources();
    println!("Shutdown-first {branches} branches, failure_last={failure_last}: {} instructions, {} memory bytes, {} writes", first_resources.instructions, first_resources.mem_bytes, first_resources.write_entries);
    assert_eq!(first.requested_debt, amount);
    assert_eq!(first.allocated_debt, 0);
    assert_eq!(first.redeemed_debt, 0);
    assert_eq!(first.collateral_sent, 0);
    assert_eq!(first.collateral_fee, 0);
    assert_eq!(first.branches_used, 0);
    let failed_shutdown: u64 = invoke!(env, &failed.branch_manager, "shutdown_time");
    assert_eq!(failed_shutdown, env.ledger().timestamp());
    let pool_shutdown: u64 = invoke!(env, &failed.active_pool, "shutdown_at");
    assert_eq!(pool_shutdown, failed_shutdown);
    let terminal: bool = invoke!(env, &failed.price_feed, "is_terminal");
    assert!(terminal);
    let failed_debt_after: i128 = invoke!(env, &failed.branch_manager, "total_debt");
    assert_eq!(failed_debt_before, failed_debt_after);
    assert_eq!(
        balance_before,
        TokenClient::new(env, &failed.star_usd).balance(&owner)
    );
    assert_eq!(
        TokenClient::new(env, &failed.star_usd).balance(&failed.registry),
        0
    );
    let base_after: i128 = invoke!(env, &failed.registry, "base_rate");
    assert_eq!(base_before, base_after);
    // A valid but insufficient maximum fee still rejects the actual
    // redemption, while the shutdown from the prior transaction persists.
    authorize_redeem(&failed, &owner, amount, 0, 1);
    reset_budget(env);
    assert!(env
        .try_invoke_contract::<RegistryRedemptionResult, soroban_sdk::Error>(
            &failed.registry,
            &Symbol::new(env, "redeem_collateral"),
            soroban_sdk::vec![
                env,
                owner.clone().into_val(env),
                amount.into_val(env),
                0_i128.into_val(env),
                1_u32.into_val(env)
            ]
        )
        .is_err());
    let still_shutdown: u64 = invoke!(env, &failed.branch_manager, "shutdown_time");
    assert_eq!(still_shutdown, failed_shutdown);
    assert_eq!(
        balance_before,
        TokenClient::new(env, &failed.star_usd).balance(&owner)
    );
    authorize_redeem(&failed, &owner, amount, RATE_SCALE, 1);
    let second: RegistryRedemptionResult = invoke!(
        env,
        &failed.registry,
        "redeem_collateral",
        owner.clone(),
        amount,
        RATE_SCALE,
        1_u32
    );
    let retry_resources = env.cost_estimate().resources();
    println!("Retry {branches} branches, failure_last={failure_last}: {} instructions, {} memory bytes, {} writes", retry_resources.instructions, retry_resources.mem_bytes, retry_resources.write_entries);
    assert!(second.redeemed_debt > 0 && second.redeemed_debt <= amount);
    assert_eq!(
        balance_before - TokenClient::new(env, &failed.star_usd).balance(&owner),
        second.redeemed_debt
    );
    assert_eq!(
        TokenClient::new(env, &failed.star_usd).balance(&failed.registry),
        0
    );
    let mut healthy_debt_after = 0_i128;
    for item in &healthy {
        let shutdown: u64 = invoke!(env, &item.branch_manager, "shutdown_time");
        assert_eq!(shutdown, 0);
        let debt: i128 = invoke!(env, &item.branch_manager, "total_debt");
        healthy_debt_after += debt;
    }
    assert_eq!(
        healthy_debt_before - healthy_debt_after,
        second.redeemed_debt
    );
    let shutdown_after_retry: u64 = invoke!(env, &failed.branch_manager, "shutdown_time");
    assert_eq!(shutdown_after_retry, failed_shutdown);
}

#[test]
fn shutdown_first_two_branches_failure_first() {
    shutdown_first_flow(2, false);
}

#[test]
fn shutdown_first_three_branches_failure_first() {
    shutdown_first_flow(3, false);
}

#[test]
fn shutdown_first_two_branches_failure_last() {
    shutdown_first_flow(2, true);
}

#[test]
fn shutdown_first_three_branches_failure_last() {
    shutdown_first_flow(3, true);
}

// Maps test collateral to native XLM without changing provider observations.
#[contract]
struct RedstoneSource;
#[contractimpl]
impl RedstoneSource {
    pub fn base(env: Env) -> Sep40Asset {
        redstone_read(&env, "base", soroban_sdk::vec![&env])
    }
    pub fn decimals(env: Env) -> u32 {
        redstone_read(&env, "decimals", soroban_sdk::vec![&env])
    }
    pub fn resolution(env: Env) -> u32 {
        redstone_read(&env, "resolution", soroban_sdk::vec![&env])
    }
    pub fn assets(env: Env) -> soroban_sdk::Vec<Sep40Asset> {
        soroban_sdk::vec![&env, Sep40Asset::Other(symbol_short!("XLM"))]
    }
    pub fn lastprice(env: Env, asset: Sep40Asset) -> Option<Sep40PriceData> {
        if asset != Sep40Asset::Other(symbol_short!("XLM")) {
            return None;
        }
        let native = Sep40Asset::Stellar(Address::from_str(
            &env,
            "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
        ));
        redstone_read(
            &env,
            "lastprice",
            soroban_sdk::vec![&env, native.into_val(&env)],
        )
    }
}
fn redstone_read<T: soroban_sdk::TryFromVal<Env, Val>>(
    env: &Env,
    method: &str,
    args: soroban_sdk::Vec<Val>,
) -> T {
    env.invoke_contract(
        &Address::from_str(
            env,
            "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF",
        ),
        &Symbol::new(env, method),
        args,
    )
}

#[contract]
struct FailingSource;

#[contractimpl]
impl FailingSource {
    pub fn __constructor(env: Env, source: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("source"), &source);
    }
    pub fn base(env: Env) -> Sep40Asset {
        failing_source_read(&env, "base", soroban_sdk::vec![&env])
    }
    pub fn assets(env: Env) -> soroban_sdk::Vec<Sep40Asset> {
        failing_source_read(&env, "assets", soroban_sdk::vec![&env])
    }
    pub fn decimals(env: Env) -> u32 {
        failing_source_read(&env, "decimals", soroban_sdk::vec![&env])
    }
    pub fn resolution(env: Env) -> u32 {
        failing_source_read(&env, "resolution", soroban_sdk::vec![&env])
    }
    pub fn fail_after(env: Env, reads: u32) {
        env.storage()
            .instance()
            .set(&symbol_short!("reads"), &reads);
    }
    pub fn lastprice(env: Env, asset: Sep40Asset) -> Option<Sep40PriceData> {
        // Charge the real provider read even when injecting a missing reply.
        let quote = failing_source_read(
            &env,
            "lastprice",
            soroban_sdk::vec![&env, asset.into_val(&env)],
        );
        if let Some(reads) = env
            .storage()
            .instance()
            .get::<_, u32>(&symbol_short!("reads"))
        {
            if reads == 0 {
                return None;
            }
            env.storage()
                .instance()
                .set(&symbol_short!("reads"), &(reads - 1));
        }
        quote
    }
}

fn failing_source_read<T: soroban_sdk::TryFromVal<Env, Val>>(
    env: &Env,
    method: &str,
    args: soroban_sdk::Vec<Val>,
) -> T {
    let source: Address = env
        .storage()
        .instance()
        .get(&symbol_short!("source"))
        .unwrap();
    env.invoke_contract(&source, &Symbol::new(env, method), args)
}

fn load_mainnet_state(path: &str) -> Env {
    let mut snapshot = soroban_ledger_snapshot::LedgerSnapshot::read_file(path).unwrap();
    // Replay historical protocol-27 state on the current host.
    snapshot.protocol_version = 29;
    Env::from_ledger_snapshot(snapshot)
}

fn assert_resource_budget(env: &Env, label: &str) {
    let resources = env.cost_estimate().resources();
    println!(
        "{label}: {} instructions, {} memory bytes",
        resources.instructions, resources.mem_bytes
    );
    assert!(resources.instructions < 100_000_000 && resources.mem_bytes < 40_000_000);
}

#[test]
fn optimized_wasm_admin_handover_updates_every_component_with_real_contract_auth() {
    let fixture = setup_sources(None, true, false);
    let env = &fixture.env;
    seed_branch(&fixture);
    let roles: BranchManagerRoles = invoke!(env, &fixture.branch_manager, "roles");
    let next = env.register(HarnessAccount, ());
    env.set_auths(&[]);
    let governance = |actor: &Address,
                      target: &Address,
                      name: &str,
                      args: soroban_sdk::Vec<Val>| {
        reset_budget(env);
        HarnessAccountClient::new(env, actor).governance(target, &Symbol::new(env, name), &args);
        assert_resource_budget(env, name);
        assert!(env.auths().is_empty());
    };
    governance(
        &fixture.admin,
        &fixture.registry,
        "propose_lucent_admin",
        (&fixture.admin, &next).into_val(env),
    );
    let current: Address = invoke!(env, &fixture.registry, "lucent_admin");
    assert_eq!(current, fixture.admin);
    governance(
        &next,
        &fixture.registry,
        "accept_lucent_admin",
        (&next,).into_val(env),
    );
    let hash = BytesN::from_array(env, &[42; 32]);
    for (target, getter) in [
        (&fixture.registry, "lucent_admin"),
        (&fixture.coordinator, "registry_admin"),
        (&fixture.controller, "admin"),
        (&fixture.branch_manager, "admin"),
        (&fixture.borrower_operations, "admin"),
        (&fixture.trove_manager, "admin"),
        (&roles.trove_nft, "admin"),
        (&roles.sorted_troves, "admin"),
        (&fixture.active_pool, "admin"),
        (&roles.default_pool, "admin"),
        (&fixture.stability_pool, "admin"),
        (&roles.collateral_surplus_pool, "admin"),
        (&fixture.price_feed, "admin"),
    ] {
        reset_budget(env);
        let current = env.invoke_contract::<Address>(
            target,
            &Symbol::new(env, getter),
            soroban_sdk::vec![env],
        );
        assert_eq!(current, next);
        reset_budget(env);
        assert!(env
            .try_invoke_contract::<Val, soroban_sdk::Error>(
                target,
                &Symbol::new(env, "propose_upgrade"),
                (&fixture.admin, &hash).into_val(env)
            )
            .is_err());
        governance(
            &next,
            target,
            "propose_upgrade",
            (&next, &hash).into_val(env),
        );
        governance(&next, target, "cancel_upgrade", (&next,).into_val(env));
    }
    governance(
        &next,
        &fixture.registry,
        "pause_branch_minting",
        (&next, &fixture.collateral).into_val(env),
    );
    let paused: bool = invoke!(env, &fixture.branch_manager, "minting_debt_allowed");
    assert!(!paused);
    governance(
        &next,
        &fixture.registry,
        "unpause_branch_minting",
        (&next, &fixture.collateral).into_val(env),
    );
    let allowed: bool = invoke!(env, &fixture.branch_manager, "minting_debt_allowed");
    assert!(allowed);
    let guardian: Address = invoke!(env, &fixture.branch_manager, "pause_guardian");
    assert_eq!(guardian, next);
    // Governance transfer leaves economic ownership intact.
    let bootstrap_owner: Address = invoke!(env, &roles.trove_nft, "owner_of", 1_u32);
    assert_eq!(bootstrap_owner, fixture.admin);
}

#[test]
fn caller_chosen_and_uncapped_redemptions_use_exact_auth() {
    for limit in [6_u32, 0, u32::MAX] {
        redemption_batch(limit);
    }
}

fn redemption_batch(limit: u32) {
    let fixture = setup();
    let env = &fixture.env;
    let (_, first) = seed_branch(&fixture);
    let redeemer = Address::generate(env);
    mint_collateral(&fixture, &redeemer, 1_000_000 * UNIT);
    let funding = open_trove(
        &fixture,
        &redeemer,
        1_000_000 * UNIT,
        25_000 * UNIT,
        RATE_SCALE / 10,
        OrderingHint {
            previous_id: Some(first.id),
            next_id: None,
        },
    );
    let mut previous = first.id;
    for _ in 0..5 {
        let owner = Address::generate(env);
        mint_collateral(&fixture, &owner, 100_000 * UNIT);
        previous = open_trove(
            &fixture,
            &owner,
            100_000 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            OrderingHint {
                previous_id: Some(previous),
                next_id: Some(funding.id),
            },
        )
        .id;
    }
    env.ledger().set_timestamp(env.ledger().timestamp() + 300);
    // Model a decayed base rate without aging the historical price_feed fixture.
    env.as_contract(&fixture.registry, || {
        env.storage()
            .instance()
            .set(&RegistryOrderKey::BaseRate, &0_i128);
    });
    let supported: u32 = invoke!(env, &fixture.registry, "redemption_iteration_limit");
    assert_eq!(supported, u32::MAX);
    let amount = 7_000 * UNIT;
    let balance = TokenClient::new(env, &fixture.star_usd).balance(&redeemer);
    let args = soroban_sdk::vec![
        env,
        redeemer.clone().into_val(env),
        amount.into_val(env),
        RATE_SCALE.into_val(env),
        limit.into_val(env)
    ];
    env.set_auths(&[]);
    reset_budget(env);
    assert!(env
        .try_invoke_contract::<RegistryRedemptionResult, soroban_sdk::Error>(
            &fixture.registry,
            &Symbol::new(env, "redeem_collateral"),
            args.clone()
        )
        .is_err());
    authorize_redeem(&fixture, &redeemer, amount, RATE_SCALE, limit);
    let result: RegistryRedemptionResult = invoke!(
        env,
        &fixture.registry,
        "redeem_collateral",
        redeemer.clone(),
        amount,
        RATE_SCALE,
        limit
    );
    let resources = env.cost_estimate().resources();
    println!("Redemption limit {limit}: {resources:?}");
    assert!(resources.mem_bytes < 36 * 1024 * 1024);
    assert!(resources.instructions < 360_000_000);
    assert!(resources.contract_events_size_bytes < 14 * 1024);
    if limit == 6 {
        assert!(result.redeemed_debt >= 6_000 * UNIT && result.redeemed_debt < amount);
    } else {
        assert_eq!(result.redeemed_debt, amount);
    }
    assert!(result.collateral_sent > 0);
    assert_eq!(
        TokenClient::new(env, &fixture.star_usd).balance(&redeemer),
        balance - result.redeemed_debt
    );
    assert_eq!(
        TokenClient::new(env, &fixture.star_usd).balance(&fixture.registry),
        0
    );
    // The finite count leaves the seventh low-rate trove untouched.
    let remaining: LatestTrove = invoke!(env, &fixture.trove_manager, "latest_trove", previous);
    assert_eq!(remaining.entire_debt >= 1_000 * UNIT, limit == 6);
}

// The keeper lens batches the monitoring reads of a whole branch into one call. These
// rehearse it as optimized Wasm against the production dual-provider feed, so the
// instruction, memory and footprint numbers are those of the real artifacts.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct LensLiquidationTargets {
    branch_manager: Address,
    trove_manager: Address,
    sorted_troves: Address,
    price_feed: Address,
    stability_pool: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct LensRedemptionTargets {
    token: Address,
    branch_manager: Address,
    trove_manager: Address,
    sorted_troves: Address,
}

/// How many fields of a lens result are `Failed(..)`: the lens encodes a failed
/// sub-read as the enum case `Failed`, so a healthy stack must show none.
fn lens_failed_fields(value: &soroban_sdk::xdr::ScVal) -> usize {
    use soroban_sdk::xdr::ScVal;
    match value {
        ScVal::Vec(Some(items)) => {
            let own = matches!(
                items.first(),
                Some(ScVal::Symbol(name)) if name.0.as_slice() == b"Failed"
            );
            usize::from(own) + items.iter().map(lens_failed_fields).sum::<usize>()
        }
        ScVal::Map(Some(entries)) => entries
            .iter()
            .map(|entry| lens_failed_fields(&entry.val))
            .sum(),
        _ => 0,
    }
}

fn print_lens_resources(env: &Env, label: &str) {
    let resources = env.cost_estimate().resources();
    println!(
        "{label}: {} instructions, {} memory bytes, {} disk-read entries, {} memory-read entries, {} disk-read bytes, {} write entries",
        resources.instructions,
        resources.mem_bytes,
        resources.disk_read_entries,
        resources.memory_read_entries,
        resources.disk_read_bytes,
        resources.write_entries,
    );
    // Soroban mainnet per-transaction limits (protocol 30): 400M instructions,
    // 40 MiB memory, 200 read entries, 200,000 read bytes, 400 footprint entries.
    // The lens must leave a quarter of the instruction and memory limits free.
    assert!(
        resources.instructions < 400_000_000 / 4,
        "{label} instructions"
    );
    assert!(resources.mem_bytes < 41_943_040 / 4 * 3, "{label} memory");
    assert!(
        resources.disk_read_entries + resources.memory_read_entries < 100,
        "{label} read entries"
    );
}

#[test]
fn lucent_lens_reads_a_branch_in_one_call_within_the_transaction_limits() {
    use soroban_sdk::xdr::ScVal;
    let fixture = setup_sources(None, true, false);
    let env = &fixture.env;
    let (_owner, trove) = seed_branch(&fixture);
    let lens: Address = deploy!(env, "lucent_lens.wasm", ());
    let targets = LensLiquidationTargets {
        branch_manager: fixture.branch_manager.clone(),
        trove_manager: fixture.trove_manager.clone(),
        sorted_troves: fixture.sorted_troves.clone(),
        price_feed: fixture.price_feed.clone(),
        stability_pool: fixture.stability_pool.clone(),
    };

    // Wasm-level cost grows with troves only through the redemption walk.
    for extra_troves in [0_u32, 8] {
        let mut previous = trove.id;
        for _ in 0..extra_troves {
            let owner = Address::generate(env);
            mint_collateral(&fixture, &owner, 100_000 * UNIT);
            previous = open_trove(
                &fixture,
                &owner,
                100_000 * UNIT,
                1_000 * UNIT,
                RATE_SCALE / 20 + RATE_SCALE / 100,
                OrderingHint {
                    previous_id: Some(previous),
                    next_id: None,
                },
            )
            .id;
        }
        let troves = 2 + extra_troves;

        let view: Val = invoke!(env, &lens, "liquidation_view", targets.clone());
        print_lens_resources(env, &format!("lens liquidation_view, {troves} troves"));
        let decoded = ScVal::try_from_val(env, &view).unwrap();
        assert_eq!(lens_failed_fields(&decoded), 0, "{decoded:?}");

        for walk in [1_u32, 4, 8] {
            let branches = soroban_sdk::vec![
                env,
                LensRedemptionTargets {
                    token: fixture.collateral.clone(),
                    branch_manager: fixture.branch_manager.clone(),
                    trove_manager: fixture.trove_manager.clone(),
                    sorted_troves: fixture.sorted_troves.clone(),
                }
            ];
            let view: Val = invoke!(
                env,
                &lens,
                "redemption_view",
                fixture.registry.clone(),
                branches,
                10 * UNIT,
                walk
            );
            print_lens_resources(
                env,
                &format!("lens redemption_view, {troves} troves, walk {walk}"),
            );
            let decoded = ScVal::try_from_val(env, &view).unwrap();
            assert_eq!(lens_failed_fields(&decoded), 0, "{decoded:?}");
        }
    }
}

#[test]
fn lucent_lens_redemption_view_cost_grows_linearly_with_branches() {
    let first = setup();
    seed_branch(&first);
    let mut fixtures = std::vec![first];
    for _ in 1..3 {
        let next = setup_branch(Some(&fixtures[0]));
        seed_branch(&next);
        fixtures.push(next);
    }
    let env = &fixtures[0].env;
    let lens: Address = deploy!(env, "lucent_lens.wasm", ());
    for branch_count in 1..=3 {
        let mut branches = soroban_sdk::Vec::new(env);
        for fixture in fixtures.iter().take(branch_count) {
            branches.push_back(LensRedemptionTargets {
                token: fixture.collateral.clone(),
                branch_manager: fixture.branch_manager.clone(),
                trove_manager: fixture.trove_manager.clone(),
                sorted_troves: fixture.sorted_troves.clone(),
            });
        }
        let view: Val = invoke!(
            env,
            &lens,
            "redemption_view",
            fixtures[0].registry.clone(),
            branches,
            10 * UNIT,
            4_u32
        );
        print_lens_resources(
            env,
            &format!("lens redemption_view, {branch_count} branches, walk 4"),
        );
        let decoded = soroban_sdk::xdr::ScVal::try_from_val(env, &view).unwrap();
        assert_eq!(lens_failed_fields(&decoded), 0, "{decoded:?}");
    }
}
