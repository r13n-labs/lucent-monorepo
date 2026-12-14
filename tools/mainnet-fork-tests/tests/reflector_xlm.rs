use std::{fs, path::PathBuf};

use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger},
    Address, Bytes, BytesN, Env, Symbol, Vec,
};

#[contract]
struct AdminRegistry;

#[contractimpl]
impl AdminRegistry {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("admin"), &admin);
    }
    pub fn lucent_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&symbol_short!("admin"))
            .unwrap()
    }
}

const PRICE_DECIMALS: u32 = 14;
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

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum Sep40Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Sep40PriceData {
    price: i128,
    timestamp: u64,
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

#[contractclient(name = "Sep40OracleClient")]
#[allow(dead_code)]
trait Sep40OracleInterface {
    fn base(env: Env) -> Sep40Asset;
    fn assets(env: Env) -> Vec<Sep40Asset>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn lastprice(env: Env, asset: Sep40Asset) -> Option<Sep40PriceData>;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum PricingMode {
    Single,
    PrimaryOnly,
    SecondaryOnly,
    DualAgreed,
    DualDiverged,
    Terminal,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct PriceQuote {
    price: PriceData,
    redemption_price: PriceData,
    mode: PricingMode,
}

#[contractclient(name = "LucentPriceFeedClient")]
#[allow(dead_code)]
trait LucentPriceFeedInterface {
    fn version(env: Env) -> u32;
    fn storage_version(env: Env) -> u32;
    fn primary(env: Env) -> OracleSource;
    fn source_policy(env: Env) -> SourcePolicy;
    fn price(env: Env) -> PriceData;
    fn quote_prices(env: Env) -> PriceQuote;
}

fn lucent_price_feed_wasm() -> std::vec::Vec<u8> {
    let path = std::env::var_os("LUCENT_XLM_PRICE_FEED_WASM")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("LUCENT_WASM_DIR")
                .map(PathBuf::from)
                .map(|directory| directory.join("xlm_usd_price_feed.wasm"))
        })
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../target/mainnet-fork-wasm/xlm_usd_price_feed.wasm")
        });
    fs::read(&path).unwrap_or_else(|error| {
        panic!(
            "failed to read Lucent price-feed Wasm at {}: {error}; run scripts/test-mainnet-price-feed-fork.sh or scripts/test-mainnet-fork.sh",
            path.display()
        )
    })
}

#[test]
fn current_mainnet_reflector_initializes_lucent_xlm_price_feed() {
    let mut env = load_mainnet_state(REFLECTOR_SNAPSHOT);
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    // This fork test isolates cross-SDK Wasm and live Reflector compatibility;
    // constructor authorization is covered separately in the contract tests.
    env.mock_all_auths_allowing_non_root_auth();

    let uploaded_hash = env
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&env, REFLECTOR_WASM));
    assert_eq!(
        uploaded_hash,
        BytesN::from_array(&env, &REFLECTOR_WASM_HASH)
    );

    let reflector = Address::from_str(&env, REFLECTOR_EXTERNAL_MAINNET);
    let base = Sep40Asset::Other(symbol_short!("USD"));
    let query_asset = Sep40Asset::Other(symbol_short!("XLM"));
    let reflector_client = Sep40OracleClient::new(&env, &reflector);

    assert_eq!(reflector_client.base(), base);
    assert_eq!(reflector_client.decimals(), PRICE_DECIMALS);
    assert!(reflector_client.resolution() > 0);
    assert!(reflector_client
        .assets()
        .iter()
        .any(|asset| asset == query_asset));

    let reflector_price = reflector_client.lastprice(&query_asset).unwrap();
    assert!(reflector_price.price > 0);
    assert!(reflector_price.timestamp <= env.ledger().timestamp());

    let admin = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .issuer()
        .address();
    let xlm_sac = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let config = PriceFeedConfig {
        primary: OracleSource {
            oracle: reflector,
            expected_base: base.clone(),
            query_asset: query_asset.clone(),
            decimals: PRICE_DECIMALS,
            max_age: 12 * 60,
        },
        source_policy: SourcePolicy::Single,
    };
    let adapter_wasm = lucent_price_feed_wasm();
    let registry = env.register(AdminRegistry, (&admin,));
    let adapter = env.register(adapter_wasm.as_slice(), (&registry, &xlm_sac, &config));
    let client = LucentPriceFeedClient::new(&env, &adapter);

    assert_eq!(client.version(), 1);
    assert_eq!(client.storage_version(), 1);
    assert_eq!(client.source_policy(), SourcePolicy::Single);
    assert_eq!(
        client.primary().query_asset,
        Sep40Asset::Other(symbol_short!("XLM"))
    );
    assert_eq!(client.price().price, reflector_price.price);

    // Reflector stops returning lastprice at two resolution periods, before
    // Lucent's 12-minute age cap. A missing reply still fails immediately.
    let provider_timeout = u64::from(reflector_client.resolution()) * 2;
    assert_eq!(provider_timeout, 600);
    env.ledger()
        .set_timestamp(reflector_price.timestamp + provider_timeout - 1);
    assert!(reflector_client.lastprice(&query_asset).is_some());
    assert_eq!(client.price().price, reflector_price.price);
    env.ledger()
        .set_timestamp(reflector_price.timestamp + provider_timeout);
    assert_eq!(reflector_client.lastprice(&query_asset), None);
    // This standalone adapter has no branch binding, so failure rolls back.
    assert!(client.try_price().is_err());
    env.ledger().set_timestamp(reflector_price.timestamp + 721);
    assert!(client.try_price().is_err());
}

#[test]
fn real_reflector_redstone_native_xlm_quotes_and_independent_expiry() {
    check_real_provider_snapshot(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../contracts/xlm-usd-price-feed/fixtures/mainnet/reflector-redstone-65245725.json"
    ));
}

#[test]
#[ignore = "requires LUCENT_PROVIDER_SNAPSHOT from the fresh deployment rehearsal"]
fn refreshed_unmodified_mainnet_providers_match_production_feed() {
    check_real_provider_snapshot(
        &std::env::var("LUCENT_PROVIDER_SNAPSHOT").expect("fresh provider snapshot path"),
    );
}

fn check_real_provider_snapshot(path: &str) {
    let mut env = load_mainnet_state(path);
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    assert_eq!(env.ledger().get().protocol_version, 29);
    env.mock_all_auths_allowing_non_root_auth();
    let xlm = Address::from_str(
        &env,
        "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
    );
    let reflector = Address::from_str(&env, REFLECTOR_EXTERNAL_MAINNET);
    let redstone = Address::from_str(
        &env,
        "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF",
    );
    let symbolic = Sep40Asset::Other(symbol_short!("XLM"));
    let native = Sep40Asset::Stellar(xlm.clone());
    let r = Sep40OracleClient::new(&env, &reflector)
        .lastprice(&symbolic)
        .unwrap();
    let d = Sep40OracleClient::new(&env, &redstone)
        .lastprice(&native)
        .unwrap();
    assert_eq!(Sep40OracleClient::new(&env, &redstone).decimals(), 8);
    assert_eq!(Sep40OracleClient::new(&env, &redstone).resolution(), 43200);
    let config = PriceFeedConfig {
        primary: OracleSource {
            oracle: reflector,
            expected_base: Sep40Asset::Other(symbol_short!("USD")),
            query_asset: symbolic,
            decimals: 14,
            max_age: 720,
        },
        source_policy: SourcePolicy::Dual(OracleSource {
            oracle: redstone,
            expected_base: Sep40Asset::Other(symbol_short!("USD")),
            query_asset: native,
            decimals: 8,
            max_age: 45000,
        }),
    };
    let admin = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .issuer()
        .address();
    let registry = env.register(AdminRegistry, (&admin,));
    let id = env.register(
        lucent_price_feed_wasm().as_slice(),
        (&registry, &xlm, &config),
    );
    env.set_auths(&[]);
    env.cost_estimate().budget().reset_unlimited();
    let client = LucentPriceFeedClient::new(&env, &id);
    let q = client.quote_prices();
    let scale = 100_000_000_000_000_i128;
    let low = r.price.min(d.price * 1_000_000);
    let high = r.price.max(d.price * 1_000_000);
    assert_eq!(q.price.price, low);
    assert_eq!(
        q.redemption_price.price,
        if (high - low) * scale <= low * (scale / 50) {
            high
        } else {
            low
        }
    );
    let resources = env.cost_estimate().resources();
    println!(
        "Real dual quote: {} instructions, {} bytes; Reflector {}, RedStone {}",
        resources.instructions, resources.mem_bytes, r.price, d.price
    );
    assert!(resources.instructions < 100_000_000 && resources.mem_bytes < 40_000_000);
    for timestamp in [r.timestamp + 721, d.timestamp + 44999, d.timestamp + 45000] {
        env.ledger().set_timestamp(timestamp);
        env.cost_estimate().budget().reset_unlimited();
        let q = client.quote_prices();
        assert_eq!(q.mode, PricingMode::SecondaryOnly);
        assert_eq!(q.price.price, d.price * 1_000_000);
        assert_eq!(q.price.updated_at, d.timestamp);
        assert_eq!(q.redemption_price, q.price);
    }
    env.ledger().set_timestamp(d.timestamp + 45001);
    assert!(client.try_quote_prices().is_err());
}

fn load_mainnet_state(path: &str) -> Env {
    let mut snapshot = soroban_ledger_snapshot::LedgerSnapshot::read_file(path).unwrap();
    // Replay historical protocol-27 state on the current host.
    snapshot.protocol_version = 29;
    Env::from_ledger_snapshot(snapshot)
}
