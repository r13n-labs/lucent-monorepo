#![cfg(test)]

use super::*;
use protocol_shared::price_feed::{PriceFeedClient, Sep40PriceData};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{
        storage::Instance as _, Address as _, AuthorizedFunction, AuthorizedInvocation, Events,
        Ledger, MockAuth, MockAuthInvoke,
    },
    vec, Address, BytesN, Env, IntoVal, Symbol, Vec,
};

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Base,
    Asset,
    Decimals,
    Price,
    Timestamp,
    Failure,
}

#[contract]
struct MockSep40Oracle;

#[contractimpl]
impl MockSep40Oracle {
    pub fn __constructor(
        env: Env,
        base: Sep40Asset,
        asset: Sep40Asset,
        decimals: u32,
        price: i128,
        timestamp: u64,
    ) {
        let storage = env.storage().instance();
        storage.set(&MockKey::Base, &base);
        storage.set(&MockKey::Asset, &asset);
        storage.set(&MockKey::Decimals, &decimals);
        storage.set(&MockKey::Price, &price);
        storage.set(&MockKey::Timestamp, &timestamp);
    }

    pub fn base(env: Env) -> Sep40Asset {
        env.storage().instance().get(&MockKey::Base).unwrap()
    }

    pub fn assets(env: Env) -> Vec<Sep40Asset> {
        vec![&env, env.storage().instance().get(&MockKey::Asset).unwrap()]
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&MockKey::Decimals).unwrap()
    }

    pub fn resolution() -> u32 {
        60
    }

    pub fn price(env: Env, asset: Sep40Asset, _timestamp: u64) -> Option<Sep40PriceData> {
        Self::lastprice(env, asset)
    }

    pub fn prices(env: Env, asset: Sep40Asset, _records: u32) -> Option<Vec<Sep40PriceData>> {
        Self::lastprice(env.clone(), asset).map(|price| vec![&env, price])
    }

    pub fn lastprice(env: Env, asset: Sep40Asset) -> Option<Sep40PriceData> {
        match env
            .storage()
            .instance()
            .get::<_, u32>(&MockKey::Failure)
            .unwrap_or(0)
        {
            1 => return None,
            2 => panic!("provider unavailable"),
            _ => (),
        }
        if env
            .storage()
            .instance()
            .get::<_, Sep40Asset>(&MockKey::Asset)
            != Some(asset)
        {
            return None;
        }
        Some(Sep40PriceData {
            price: env.storage().instance().get(&MockKey::Price).unwrap(),
            timestamp: env.storage().instance().get(&MockKey::Timestamp).unwrap(),
        })
    }

    pub fn set_observation(env: Env, price: i128, timestamp: u64) {
        env.storage().instance().set(&MockKey::Price, &price);
        env.storage()
            .instance()
            .set(&MockKey::Timestamp, &timestamp);
    }
}

#[contracttype]
#[derive(Clone)]
enum BranchKey {
    AdminRegistry,
    Admin,
    PriceFeed,
    ShutdownAt,
    ShutdownPrice,
}

#[contract]
struct MockBranchManager;

#[contractimpl]
impl MockBranchManager {
    pub fn __constructor(env: Env, admin: Address, price_feed: Address) {
        let registry = XlmUsdPriceFeedClient::new(&env, &price_feed).admin_registry();
        env.storage()
            .instance()
            .set(&BranchKey::AdminRegistry, &registry);
        env.storage().instance().set(&BranchKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&BranchKey::PriceFeed, &price_feed);
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&BranchKey::Admin).unwrap()
    }

    pub fn admin_registry(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&BranchKey::AdminRegistry)
            .unwrap()
    }

    pub fn price_feed(env: Env) -> Address {
        env.storage().instance().get(&BranchKey::PriceFeed).unwrap()
    }

    pub fn require_live_price(env: Env) -> Result<PriceData, Error> {
        let price_feed = Self::price_feed(env.clone());
        let fetched = XlmUsdPriceFeedClient::new(&env, &price_feed)
            .fetch_price(&env.current_contract_address());
        if fetched.new_failure {
            return Err(Error::TerminalFailure);
        }
        Ok(fetched.price)
    }

    pub fn fetch_quote(env: Env) -> PriceFetch {
        XlmUsdPriceFeedClient::new(&env, &Self::price_feed(env.clone()))
            .fetch_price(&env.current_contract_address())
    }

    pub fn fetch_redemption(env: Env) -> PriceFetch {
        XlmUsdPriceFeedClient::new(&env, &Self::price_feed(env.clone()))
            .fetch_redemption_price(&env.current_contract_address())
    }

    pub fn shutdown_from_price_feed_failure(
        env: Env,
        price_feed: Address,
        last_good_price: i128,
    ) -> u64 {
        price_feed.require_auth();
        assert_eq!(price_feed, Self::price_feed(env.clone()));
        let existing = Self::shutdown_at(env.clone());
        if existing != 0 {
            return existing;
        }
        let timestamp = env.ledger().timestamp();
        env.storage()
            .instance()
            .set(&BranchKey::PriceFeed, &price_feed);
        env.storage()
            .instance()
            .set(&BranchKey::ShutdownAt, &timestamp);
        env.storage()
            .instance()
            .set(&BranchKey::ShutdownPrice, &last_good_price);
        timestamp
    }

    pub fn shutdown_at(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&BranchKey::ShutdownAt)
            .unwrap_or(0)
    }

    pub fn shutdown_price(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&BranchKey::ShutdownPrice)
            .unwrap_or(0)
    }
}

struct Fixture {
    env: Env,
    admin: Address,
    xlm_sac: Address,
    price_feed: Address,
    primary: Address,
    secondary: Address,
    branch: Address,
}

fn account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn source(env: &Env, asset: &Sep40Asset, base: &Sep40Asset, decimals: u32, price: i128) -> Address {
    env.register(
        MockSep40Oracle,
        (base, asset, &decimals, &price, &env.ledger().timestamp()),
    )
}

fn setup_with_secondary(include_secondary: bool) -> Fixture {
    setup_with_source_age(include_secondary, 300)
}

fn setup_with_source_age(include_secondary: bool, source_max_age: u64) -> Fixture {
    setup_with_ages(include_secondary, source_max_age, source_max_age)
}

fn setup_with_ages(include_secondary: bool, primary_age: u64, secondary_age: u64) -> Fixture {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let admin = account(&env);
    let xlm_sac = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let base = Sep40Asset::Other(symbol_short!("USD"));
    let primary_asset = Sep40Asset::Other(symbol_short!("XLM"));
    let secondary_asset = Sep40Asset::Stellar(xlm_sac.clone());
    let primary = source(&env, &primary_asset, &base, PRICE_DECIMALS, PRICE_SCALE / 4);
    let secondary = source(
        &env,
        &secondary_asset,
        &base,
        PRICE_DECIMALS,
        PRICE_SCALE * 251 / 1_000,
    );
    let price_feed = env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&env, &admin),
            &xlm_sac,
            &PriceFeedConfig {
                primary: OracleSource {
                    oracle: primary.clone(),
                    expected_base: base.clone(),
                    query_asset: primary_asset,
                    decimals: PRICE_DECIMALS,
                    max_age: primary_age,
                },
                source_policy: if include_secondary {
                    SourcePolicy::Dual(OracleSource {
                        oracle: secondary.clone(),
                        expected_base: base,
                        query_asset: secondary_asset,
                        decimals: PRICE_DECIMALS,
                        max_age: secondary_age,
                    })
                } else {
                    SourcePolicy::Single
                },
            },
        ),
    );
    let branch = env.register(MockBranchManager, (&admin, &price_feed));
    XlmUsdPriceFeedClient::new(&env, &price_feed).bind_branch(&admin, &branch);
    Fixture {
        env,
        admin,
        xlm_sac,
        price_feed,
        primary,
        secondary,
        branch,
    }
}

fn setup() -> Fixture {
    setup_with_secondary(true)
}

fn setup_single() -> Fixture {
    setup_with_secondary(false)
}

fn deploy_without_usable_sources(dual: bool) {
    let f = setup_with_secondary(dual);
    let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
    let config = PriceFeedConfig {
        primary: price_feed.primary(),
        source_policy: price_feed.source_policy(),
    };
    for source in [&f.primary, &f.secondary] {
        f.env.as_contract(source, || {
            f.env.storage().instance().set(&MockKey::Failure, &1_u32);
        });
    }
    f.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&f.env, &f.admin),
            &f.xlm_sac,
            &config,
        ),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #23)")]
fn constructor_rejects_an_unavailable_single_source() {
    deploy_without_usable_sources(false);
}

#[test]
#[should_panic(expected = "Error(Contract, #23)")]
fn constructor_rejects_two_unavailable_sources() {
    deploy_without_usable_sources(true);
}

#[test]
fn constructor_requires_the_exact_admin_authorization_tree() {
    let fixture = setup_single();
    let config = PriceFeedConfig {
        primary: OracleSource {
            oracle: fixture.primary.clone(),
            expected_base: Sep40Asset::Other(symbol_short!("USD")),
            query_asset: Sep40Asset::Other(symbol_short!("XLM")),
            decimals: PRICE_DECIMALS,
            max_age: 300,
        },
        source_policy: SourcePolicy::Single,
    };

    let admin_registry = protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin);
    let price_feed = fixture.env.register(
        XlmUsdPriceFeed,
        (&admin_registry, &fixture.xlm_sac, &config),
    );
    assert_eq!(
        fixture.env.auths(),
        [(
            fixture.admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    price_feed,
                    Symbol::new(&fixture.env, "__constructor"),
                    (&admin_registry, &fixture.xlm_sac, &config).into_val(&fixture.env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
}

#[test]
fn binding_is_one_time_and_requires_the_exact_admin_authorization() {
    let fixture = setup_single();
    // MockAuth represents a contract wallet. Classic accounts require signed
    // authorization entries, so use a contract address for this exact tree.
    let admin = fixture
        .env
        .register(MockBranchManager, (&fixture.admin, &fixture.price_feed));
    let config = PriceFeedConfig {
        primary: XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed).primary(),
        source_policy: SourcePolicy::Single,
    };
    let id = fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &admin),
            &fixture.xlm_sac,
            &config,
        ),
    );
    let branch = fixture.env.register(MockBranchManager, (&admin, &id));
    let wrong_branch = fixture
        .env
        .register(MockBranchManager, (&admin, &fixture.price_feed));
    let client = XlmUsdPriceFeedClient::new(&fixture.env, &id);
    fixture.env.set_auths(&[]);
    assert!(client.try_bind_branch(&admin, &branch).is_err());
    assert_eq!(client.try_branch_manager(), Err(Ok(Error::BranchNotBound)));
    let wrong_invocation = MockAuthInvoke {
        contract: &id,
        fn_name: "bind_branch",
        args: (&admin, &wrong_branch).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let wrong_auth = [MockAuth {
        address: &admin,
        invoke: &wrong_invocation,
    }];
    assert_eq!(
        client
            .mock_auths(&wrong_auth)
            .try_bind_branch(&admin, &wrong_branch),
        Err(Ok(Error::InvalidBranchManager))
    );
    assert_eq!(client.try_branch_manager(), Err(Ok(Error::BranchNotBound)));
    let invocation = MockAuthInvoke {
        contract: &id,
        fn_name: "bind_branch",
        args: (&admin, &branch).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let auth = [MockAuth {
        address: &admin,
        invoke: &invocation,
    }];
    client.mock_auths(&auth).bind_branch(&admin, &branch);
    assert_eq!(client.branch_manager(), branch);
    assert_eq!(
        client.mock_auths(&auth).try_bind_branch(&admin, &branch),
        Err(Ok(Error::BranchAlreadyBound))
    );
}

#[test]
fn branch_only_fetch_rejects_spoofing_and_reports_cannot_target_another_branch() {
    let fixture = setup_single();
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let wrong_branch = fixture
        .env
        .register(MockBranchManager, (&fixture.admin, &fixture.price_feed));
    fixture.env.set_auths(&[]);
    assert_eq!(
        price_feed.try_fetch_price(&wrong_branch),
        Err(Ok(Error::UnauthorizedBranch))
    );
    assert!(price_feed.try_fetch_price(&fixture.branch).is_err());
    assert_eq!(
        price_feed.try_fetch_redemption_price(&wrong_branch),
        Err(Ok(Error::UnauthorizedBranch))
    );
    assert!(price_feed
        .try_fetch_redemption_price(&fixture.branch)
        .is_err());
    assert_eq!(
        price_feed.try_report_terminal_failure(&wrong_branch),
        Err(Ok(Error::InvalidBranchManager))
    );
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &fixture.branch).shutdown_at(),
        0
    );
}

#[test]
fn committed_failure_never_reads_a_recovered_source() {
    let fixture = setup_single();
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let expected = price_feed.last_good_price();
    fixture.env.ledger().set_timestamp(1_301);
    fixture.env.set_auths(&[]);
    assert_eq!(price_feed.price(), expected);
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &fixture.branch).shutdown_at(),
        1_301
    );
    MockSep40OracleClient::new(&fixture.env, &fixture.primary)
        .set_observation(&(PRICE_SCALE / 2), &1_301);
    assert_eq!(price_feed.price(), expected);
    assert_eq!(price_feed.last_good_price(), expected);
    assert_eq!(price_feed.report_terminal_failure(&fixture.branch), 1_301);
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn implements_lucent_interface_and_uses_the_lower_agreeing_price() {
    let fixture = setup();
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let shared = PriceFeedClient::new(&fixture.env, &fixture.price_feed);

    assert_eq!(price_feed.admin(), fixture.admin);
    assert_eq!(shared.asset(), fixture.xlm_sac);
    assert_eq!(shared.quote(), symbol_short!("USD"));
    assert_eq!(shared.decimals(), PRICE_DECIMALS);
    assert_eq!(shared.max_age(), 300);
    assert_eq!(shared.price().price, PRICE_SCALE / 4);
    assert_eq!(
        price_feed.primary().query_asset,
        Sep40Asset::Other(symbol_short!("XLM"))
    );
    assert_eq!(
        price_feed.source_policy(),
        SourcePolicy::Dual(OracleSource {
            oracle: fixture.secondary.clone(),
            expected_base: Sep40Asset::Other(symbol_short!("USD")),
            query_asset: Sep40Asset::Stellar(fixture.xlm_sac.clone()),
            decimals: PRICE_DECIMALS,
            max_age: 300,
        })
    );
    assert_eq!(price_feed.version(), CONTRACT_VERSION);
    assert_eq!(price_feed.storage_version(), STORAGE_VERSION);
}

#[test]
fn normalizes_a_lower_precision_sep40_source() {
    let fixture = setup();
    MockSep40OracleClient::new(&fixture.env, &fixture.primary).set_observation(&2_500_000, &1_000);
    let primary = OracleSource {
        oracle: fixture.primary.clone(),
        expected_base: Sep40Asset::Other(symbol_short!("USD")),
        query_asset: Sep40Asset::Other(symbol_short!("XLM")),
        decimals: 7,
        max_age: 300,
    };
    // Reconfigure the mock's declared decimals before deploying another
    // adapter; production source precision is immutable.
    fixture.env.as_contract(&fixture.primary, || {
        fixture
            .env
            .storage()
            .instance()
            .set(&MockKey::Decimals, &7_u32);
    });
    let adapter = fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin),
            &fixture.xlm_sac,
            &PriceFeedConfig {
                primary,
                source_policy: SourcePolicy::Dual(OracleSource {
                    oracle: fixture.secondary,
                    expected_base: Sep40Asset::Other(symbol_short!("USD")),
                    query_asset: Sep40Asset::Stellar(fixture.xlm_sac.clone()),
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                }),
            },
        ),
    );

    assert_eq!(
        XlmUsdPriceFeedClient::new(&fixture.env, &adapter)
            .price()
            .price,
        PRICE_SCALE / 4
    );
}

#[test]
fn single_source_freezes_and_shuts_down_at_the_first_invalid_second() {
    let fixture = setup_with_source_age(false, 12 * 60);
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    assert_eq!(price_feed.source_policy(), SourcePolicy::Single);
    assert_eq!(price_feed.max_age(), 720);
    fixture.env.set_auths(&[]);

    fixture.env.ledger().set_timestamp(1_100);
    MockSep40OracleClient::new(&fixture.env, &fixture.primary)
        .set_observation(&(PRICE_SCALE / 2), &1_100);
    assert_eq!(price_feed.price().price, PRICE_SCALE / 2);

    fixture.env.ledger().set_timestamp(1_819);
    assert_eq!(price_feed.price().price, PRICE_SCALE / 2);
    assert!(!price_feed.is_terminal());
    fixture.env.ledger().set_timestamp(1_820);
    assert_eq!(price_feed.price().price, PRICE_SCALE / 2);
    assert!(!price_feed.is_terminal());
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &fixture.branch).shutdown_at(),
        0
    );
    fixture.env.ledger().set_timestamp(1_821);
    assert_eq!(price_feed.price().price, PRICE_SCALE / 2);
    assert!(price_feed.is_terminal());
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &fixture.branch).shutdown_at(),
        1_821
    );
    assert_eq!(price_feed.last_good_price().price, PRICE_SCALE / 2);
}

#[test]
fn failed_live_operation_rolls_back_failure_and_allows_source_recovery() {
    let fixture = setup_single();
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let primary = MockSep40OracleClient::new(&fixture.env, &fixture.primary);

    primary.set_observation(&0, &1_000);
    let branch = MockBranchManagerClient::new(&fixture.env, &fixture.branch);
    fixture.env.set_auths(&[]);
    assert_eq!(
        branch.try_require_live_price(),
        Err(Ok(Error::TerminalFailure))
    );
    assert_eq!(branch.shutdown_at(), 0);
    assert_eq!(price_feed.last_good_price().price, PRICE_SCALE / 4);

    // The rejected operation did not commit the adapter's permanent mode.
    fixture.env.ledger().set_timestamp(1_001);
    primary.set_observation(&(PRICE_SCALE / 5), &1_001);
    assert_eq!(price_feed.price().price, PRICE_SCALE / 5);
    assert_eq!(price_feed.report_terminal_failure(&fixture.branch), 0);
}

#[test]
fn invalid_single_source_can_be_reported_in_the_same_ledger() {
    let fixture = setup_with_source_age(false, 12 * 60);
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let branch_id = fixture.branch.clone();
    MockSep40OracleClient::new(&fixture.env, &fixture.primary).set_observation(&0, &1_000);

    fixture.env.set_auths(&[]);
    assert_eq!(price_feed.report_terminal_failure(&branch_id), 1_000);
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &branch_id).shutdown_price(),
        PRICE_SCALE / 4
    );
}

#[test]
fn missing_single_source_shuts_down_before_twelve_minutes() {
    let fixture = setup_with_source_age(false, 12 * 60);
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let expected = price_feed.last_good_price();
    // Simulate a provider that stops returning an XLM observation at 10 minutes.
    fixture
        .env
        .ledger()
        .set_timestamp(expected.updated_at + 600);
    fixture.env.as_contract(&fixture.primary, || {
        fixture
            .env
            .storage()
            .instance()
            .set(&MockKey::Asset, &Sep40Asset::Other(symbol_short!("BTC")));
    });
    assert_eq!(
        MockSep40OracleClient::new(&fixture.env, &fixture.primary)
            .lastprice(&Sep40Asset::Other(symbol_short!("XLM"))),
        None
    );
    fixture.env.set_auths(&[]);
    assert_eq!(price_feed.price(), expected);
    assert!(price_feed.is_terminal());
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &fixture.branch).shutdown_at(),
        expected.updated_at + 600
    );
}

#[test]
fn constructor_accepts_per_source_age_bounds() {
    for dual in [false, true] {
        for (primary_age, secondary_age) in [(1, 1), (720, 46_800)] {
            let f = setup_with_ages(dual, primary_age, secondary_age);
            let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
            assert_eq!(price_feed.primary().max_age, primary_age);
            assert_eq!(
                price_feed.max_age(),
                if dual { secondary_age } else { primary_age }
            );
        }
    }
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn constructor_rejects_single_source_age_above_twelve_minutes() {
    setup_with_ages(false, 721, 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn constructor_rejects_primary_age_above_twelve_minutes_with_a_secondary() {
    setup_with_ages(true, 721, 45_000);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn constructor_rejects_secondary_age_above_thirteen_hours() {
    setup_with_ages(true, 720, 46_801);
}

#[test]
fn one_stale_source_fails_over_to_the_other() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_301);
    MockSep40OracleClient::new(&fixture.env, &fixture.secondary)
        .set_observation(&(PRICE_SCALE * 26 / 100), &1_301);

    assert_eq!(
        XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed)
            .price()
            .price,
        PRICE_SCALE * 26 / 100
    );
}

#[test]
fn lone_source_can_follow_large_market_moves() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_301);
    MockSep40OracleClient::new(&fixture.env, &fixture.secondary)
        .set_observation(&(PRICE_SCALE / 2), &1_301);

    assert_eq!(
        XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed)
            .price()
            .price,
        PRICE_SCALE / 2
    );
}

#[test]
fn disagreement_uses_the_lower_price_without_shutdown() {
    let fixture = setup();
    let primary = MockSep40OracleClient::new(&fixture.env, &fixture.primary);
    let secondary = MockSep40OracleClient::new(&fixture.env, &fixture.secondary);
    primary.set_observation(&(PRICE_SCALE / 10), &1_000);
    secondary.set_observation(&(PRICE_SCALE / 2), &1_000);
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);

    assert_eq!(price_feed.price().price, PRICE_SCALE / 10);
    assert_eq!(price_feed.last_good_price().price, PRICE_SCALE / 10);
    let quote = price_feed.quote_prices();
    assert_eq!(quote.redemption_price.price, PRICE_SCALE / 10);
    assert_eq!(quote.mode, PricingMode::DualDiverged);
    assert!(!price_feed.is_terminal());
}

#[test]
fn terminal_failure_report_is_permissionless_on_first_stale_second() {
    let fixture = setup();
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let branch_id = fixture.branch.clone();
    assert_eq!(price_feed.report_terminal_failure(&branch_id), 0);

    fixture.env.ledger().set_timestamp(1_301);
    assert_eq!(
        MockBranchManagerClient::new(&fixture.env, &branch_id).try_require_live_price(),
        Err(Ok(Error::TerminalFailure))
    );
    let expected_shutdown_price = price_feed.last_good_price().price;
    fixture.env.set_auths(&[]);
    let shutdown_at = price_feed.report_terminal_failure(&branch_id);
    let branch = MockBranchManagerClient::new(&fixture.env, &branch_id);
    assert_eq!(shutdown_at, 1_301);
    assert_eq!(branch.shutdown_at(), shutdown_at);
    assert_eq!(branch.price_feed(), fixture.price_feed);
    assert_eq!(branch.shutdown_price(), expected_shutdown_price);
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn failure_report_refreshes_a_live_observation_then_reports_first_stale_second() {
    let fixture = setup();
    let price_feed = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let branch_id = fixture.branch.clone();

    fixture.env.ledger().set_timestamp(1_500);
    MockSep40OracleClient::new(&fixture.env, &fixture.primary)
        .set_observation(&(PRICE_SCALE / 4), &1_500);
    MockSep40OracleClient::new(&fixture.env, &fixture.secondary)
        .set_observation(&(PRICE_SCALE * 251 / 1_000), &1_500);
    assert_eq!(price_feed.report_terminal_failure(&branch_id), 0);
    assert_eq!(price_feed.last_good_price().updated_at, 1_500);

    // The accepted observation remains live through its exact age boundary.
    fixture.env.ledger().set_timestamp(1_800);
    assert_eq!(price_feed.report_terminal_failure(&branch_id), 0);
    fixture.env.ledger().set_timestamp(1_801);
    assert_eq!(price_feed.report_terminal_failure(&branch_id), 1_801);
}

#[test]
#[should_panic]
fn constructor_rejects_a_source_with_the_wrong_base() {
    let fixture = setup();
    fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin),
            &fixture.xlm_sac,
            &PriceFeedConfig {
                primary: OracleSource {
                    oracle: fixture.primary.clone(),
                    expected_base: Sep40Asset::Other(symbol_short!("EUR")),
                    query_asset: Sep40Asset::Other(symbol_short!("XLM")),
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                },
                source_policy: SourcePolicy::Single,
            },
        ),
    );
}

#[test]
#[should_panic]
fn constructor_rejects_a_non_usd_feed_even_when_its_declared_base_matches() {
    let fixture = setup();
    let eur = Sep40Asset::Other(symbol_short!("EUR"));
    let xlm = Sep40Asset::Other(symbol_short!("XLM"));
    let eur_primary = source(&fixture.env, &xlm, &eur, PRICE_DECIMALS, PRICE_SCALE / 4);
    fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin),
            &fixture.xlm_sac,
            &PriceFeedConfig {
                primary: OracleSource {
                    oracle: eur_primary,
                    expected_base: eur.clone(),
                    query_asset: xlm.clone(),
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                },
                source_policy: SourcePolicy::Single,
            },
        ),
    );
}

#[test]
#[should_panic]
fn constructor_rejects_a_non_xlm_query_asset() {
    let fixture = setup();
    let base = Sep40Asset::Other(symbol_short!("USD"));
    let btc = Sep40Asset::Other(symbol_short!("BTC"));
    let btc_source = source(&fixture.env, &btc, &base, PRICE_DECIMALS, PRICE_SCALE);
    fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin),
            &fixture.xlm_sac,
            &PriceFeedConfig {
                primary: OracleSource {
                    oracle: btc_source,
                    expected_base: base.clone(),
                    query_asset: btc,
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                },
                source_policy: SourcePolicy::Single,
            },
        ),
    );
}

#[test]
#[should_panic]
fn constructor_rejects_a_query_asset_missing_from_source_metadata() {
    let fixture = setup();
    let base = Sep40Asset::Other(symbol_short!("USD"));
    fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin),
            &fixture.xlm_sac,
            &PriceFeedConfig {
                primary: OracleSource {
                    oracle: fixture.primary,
                    expected_base: base.clone(),
                    query_asset: Sep40Asset::Stellar(fixture.xlm_sac.clone()),
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                },
                source_policy: SourcePolicy::Single,
            },
        ),
    );
}

#[test]
#[should_panic]
fn constructor_rejects_duplicate_dual_sources() {
    let fixture = setup();
    let base = Sep40Asset::Other(symbol_short!("USD"));
    fixture.env.register(
        XlmUsdPriceFeed,
        (
            &protocol_shared::testutils::admin_registry(&fixture.env, &fixture.admin),
            &fixture.xlm_sac,
            &PriceFeedConfig {
                primary: OracleSource {
                    oracle: fixture.primary.clone(),
                    expected_base: base.clone(),
                    query_asset: Sep40Asset::Other(symbol_short!("XLM")),
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                },
                source_policy: SourcePolicy::Dual(OracleSource {
                    oracle: fixture.primary,
                    expected_base: base,
                    query_asset: Sep40Asset::Other(symbol_short!("XLM")),
                    decimals: PRICE_DECIMALS,
                    max_age: 300,
                }),
            },
        ),
    );
}

#[test]
fn upgrade_proposal_is_admin_only_validated_and_cancelable() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_000);
    let client = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let hash = BytesN::from_array(&fixture.env, &[7; 32]);
    let zero = BytesN::from_array(&fixture.env, &[0; 32]);
    let non_admin = account(&fixture.env);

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
    fixture.env.ledger().set_timestamp(2_000);
    let client = XlmUsdPriceFeedClient::new(&fixture.env, &fixture.price_feed);
    let hash = BytesN::from_array(&fixture.env, &[3; 32]);
    let wrong = BytesN::from_array(&fixture.env, &[4; 32]);
    client.propose_upgrade(&fixture.admin, &hash);
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wrong),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &hash),
        Err(Ok(Error::UpgradeTimelockNotElapsed))
    );
}

#[test]
fn redemption_band_is_exact_symmetric_and_keeps_source_timestamps() {
    for reversed in [false, true] {
        for difference in [
            0,
            PRICE_SCALE / 50 - 1,
            PRICE_SCALE / 50,
            PRICE_SCALE / 50 + 1,
            PRICE_SCALE,
        ] {
            let f = setup();
            f.env.ledger().set_timestamp(1_010);
            let low = PriceData {
                price: PRICE_SCALE,
                updated_at: 1_005,
            };
            let high = PriceData {
                price: PRICE_SCALE + difference,
                updated_at: 1_007,
            };
            let (a, b) = if reversed {
                (&high, &low)
            } else {
                (&low, &high)
            };
            MockSep40OracleClient::new(&f.env, &f.primary).set_observation(&a.price, &a.updated_at);
            MockSep40OracleClient::new(&f.env, &f.secondary)
                .set_observation(&b.price, &b.updated_at);
            f.env.set_auths(&[]);
            let branch = MockBranchManagerClient::new(&f.env, &f.branch);
            let fetched = branch.fetch_quote();
            let redemption = branch.fetch_redemption();
            assert_eq!(fetched.price.price, low.price);
            let agreed = difference <= PRICE_SCALE / 50;
            assert_eq!(
                redemption.price.price,
                if agreed { high.price } else { low.price }
            );
            if difference != 0 {
                assert_eq!(fetched.price.updated_at, low.updated_at);
                assert_eq!(
                    redemption.price.updated_at,
                    if agreed {
                        high.updated_at
                    } else {
                        low.updated_at
                    }
                );
            }
            let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
            assert_eq!(price_feed.last_good_price(), fetched.price);
            assert!(!fetched.new_failure);
            assert!(!redemption.new_failure);
            assert!(!price_feed.is_terminal());
            assert!(f.env.auths().is_empty());
        }
    }
    assert!(within_deviation(MAX_PRICE, MAX_PRICE).unwrap());
    assert!(!within_deviation(1, MAX_PRICE).unwrap());
}

#[test]
fn either_failed_provider_uses_the_other_and_recovers_without_a_price_jump_cap() {
    for fail_primary in [true, false] {
        for failure in 0..9 {
            let f = setup_with_ages(true, 720, 45_000);
            f.env.ledger().set_timestamp(2_000);
            let (failed, healthy) = if fail_primary {
                (&f.primary, &f.secondary)
            } else {
                (&f.secondary, &f.primary)
            };
            MockSep40OracleClient::new(&f.env, healthy).set_observation(&(PRICE_SCALE / 2), &2_000);
            MockSep40OracleClient::new(&f.env, failed).set_observation(&(PRICE_SCALE / 4), &2_000);
            f.env.as_contract(failed, || {
                let db = f.env.storage().instance();
                match failure {
                    0 => db.set(&MockKey::Failure, &1_u32),
                    1 => db.set(&MockKey::Failure, &2_u32),
                    2 => db.set(&MockKey::Price, &0_i128),
                    3 => db.set(&MockKey::Price, &-1_i128),
                    4 => db.set(&MockKey::Price, &(MAX_PRICE + 1)),
                    5 => db.set(&MockKey::Timestamp, &2_001_u64),
                    6 => db.set(&MockKey::Decimals, &8_u32),
                    7 => db.set(&MockKey::Base, &Sep40Asset::Other(symbol_short!("EUR"))),
                    _ => db.set(&MockKey::Asset, &Sep40Asset::Other(symbol_short!("BTC"))),
                }
            });
            f.env.set_auths(&[]);
            let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
            let q = price_feed.quote_prices();
            assert_eq!(q.price.price, PRICE_SCALE / 2);
            assert_eq!(q.redemption_price, q.price);
            assert_eq!(
                q.mode,
                if fail_primary {
                    PricingMode::SecondaryOnly
                } else {
                    PricingMode::PrimaryOnly
                }
            );
            assert!(!price_feed.is_terminal());
            assert_eq!(
                MockBranchManagerClient::new(&f.env, &f.branch).shutdown_at(),
                0
            );
            f.env.as_contract(failed, || {
                let db = f.env.storage().instance();
                db.set(&MockKey::Failure, &0_u32);
                db.set(&MockKey::Decimals, &PRICE_DECIMALS);
                db.set(&MockKey::Base, &Sep40Asset::Other(symbol_short!("USD")));
                db.set(
                    &MockKey::Asset,
                    &if fail_primary {
                        Sep40Asset::Other(symbol_short!("XLM"))
                    } else {
                        Sep40Asset::Stellar(f.xlm_sac.clone())
                    },
                );
            });
            MockSep40OracleClient::new(&f.env, failed)
                .set_observation(&(PRICE_SCALE * 51 / 100), &2_000);
            let q = price_feed.quote_prices();
            assert_eq!(q.mode, PricingMode::DualAgreed);
            assert_eq!(q.redemption_price.price, PRICE_SCALE * 51 / 100);
        }
    }
}

#[test]
fn per_source_expiry_uses_inclusive_boundaries_and_only_both_failures_shutdown() {
    let f = setup_with_ages(true, 720, 45_000);
    f.env.set_auths(&[]);
    let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
    for age in [719, 720] {
        f.env.ledger().set_timestamp(1_000 + age);
        assert_eq!(price_feed.quote_prices().mode, PricingMode::DualAgreed);
    }
    for age in [721, 44_999, 45_000] {
        f.env.ledger().set_timestamp(1_000 + age);
        let q = price_feed.quote_prices();
        assert_eq!(q.mode, PricingMode::SecondaryOnly);
        assert_eq!(q.price.updated_at, 1_000);
        assert_eq!(q.price, q.redemption_price);
    }
    let last = price_feed.last_good_price();
    f.env.ledger().set_timestamp(46_001);
    let q = price_feed.quote_prices();
    assert_eq!(q.mode, PricingMode::Terminal);
    assert_eq!(q.price, last);
    assert_eq!(q.redemption_price, last);
    assert_eq!(
        MockBranchManagerClient::new(&f.env, &f.branch).shutdown_at(),
        46_001
    );
}

#[test]
fn redemption_quotes_cannot_raise_the_frozen_shutdown_price() {
    let f = setup();
    f.env.set_auths(&[]);
    let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
    let branch = MockBranchManagerClient::new(&f.env, &f.branch);
    let normal = branch.fetch_quote();
    let redemption = branch.fetch_redemption();
    assert!(redemption.price.price > normal.price.price);
    assert_eq!(price_feed.last_good_price(), normal.price);
    f.env.ledger().set_timestamp(1_301);
    let terminal = branch.fetch_redemption();
    assert_eq!(terminal.price, normal.price);
    assert!(terminal.new_failure);
    assert!(price_feed.is_terminal());
    let repeated = branch.fetch_quote();
    assert_eq!(repeated.price, normal.price);
    assert!(!repeated.new_failure);
}

#[test]
fn unchanged_quotes_extend_ttl_and_only_quote_changes_emit_events() {
    let f = setup();
    f.env.set_auths(&[]);
    let price_feed = XlmUsdPriceFeedClient::new(&f.env, &f.price_feed);
    let initial = price_feed.quote_prices();
    for provider in [&f.primary, &f.secondary] {
        f.env.as_contract(provider, || {
            let max = f.env.storage().max_ttl();
            f.env.storage().instance().extend_ttl(max, max);
        });
    }
    let ttl = f
        .env
        .as_contract(&f.price_feed, || f.env.storage().instance().get_ttl());
    f.env
        .ledger()
        .set_sequence_number(f.env.ledger().sequence() + ttl - 10);

    assert_eq!(price_feed.quote_prices(), initial);
    assert!(f.env.events().all().events().is_empty());
    assert!(
        f.env
            .as_contract(&f.price_feed, || f.env.storage().instance().get_ttl())
            > 10
    );

    MockSep40OracleClient::new(&f.env, &f.secondary)
        .set_observation(&(PRICE_SCALE * 252 / 1_000), &1_000);
    let changed = price_feed.quote_prices();
    assert_eq!(f.env.events().all().events().len(), 1);
    assert_eq!(changed.price, initial.price);
    assert_ne!(changed.redemption_price, initial.redemption_price);
    assert_eq!(price_feed.last_good_price(), initial.price);
    assert_eq!(price_feed.quote_prices(), changed);
    assert!(f.env.events().all().events().is_empty());
}
