extern crate std;

use std::{format, string::String as StdString, vec::Vec};

use protocol_shared::{
    price_feed::PriceData,
    troves::{RiskParameters, Trove, RATE_SCALE},
};
use soroban_sdk::{contract, contractimpl, testutils::Address as _, Bytes, Symbol};

use super::*;
use crate::{art::Sky, fixed, text::Sink};

const OWNER: &[u8] = b"GBOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const UNIT: i128 = 10_000_000;
const MCR: i128 = RATE_SCALE * 110 / 100;
const CCR: i128 = RATE_SCALE * 150 / 100;

#[derive(Clone, Copy)]
enum Case {
    Safe,
    Moderate,
    Near,
    Zombie,
}

impl Case {
    /// 1,000 XLM against 100 starUSD at $0.25 (250%), $0.13 (130%), $0.115
    /// (115%); the zombie case has no price.
    fn price(self) -> i128 {
        match self {
            Case::Safe => RATE_SCALE / 4,
            Case::Moderate => RATE_SCALE * 13 / 100,
            Case::Near => RATE_SCALE * 115 / 1000,
            Case::Zombie => 0,
        }
    }
}

fn card(network: &'static str, id: u32, case: Case) -> Card<'static> {
    let (collateral, debt, price) = (1_000 * UNIT, 100 * UNIT, case.price());
    Card {
        id,
        network,
        zombie: matches!(case, Case::Zombie),
        collateral,
        debt,
        annual_interest_rate: RATE_SCALE * 5 / 100,
        owner: OWNER,
        collateral_ratio: (price > 0).then(|| collateral * price / debt),
        minimum_collateral_ratio: MCR,
        critical_collateral_ratio: CCR,
    }
}

fn svg(card: &Card) -> Vec<u8> {
    let mut out = Vec::new();
    art::svg(&mut out, card);
    out
}

fn hex(env: &Env, bytes: &[u8]) -> StdString {
    let hash = env.crypto().sha256(&Bytes::from_slice(env, bytes));
    hash.to_array().iter().map(|b| format!("{b:02x}")).collect()
}

fn decode_base64(text: &[u8]) -> Vec<u8> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => panic!("not base64: {c}"),
    };
    let mut out = Vec::new();
    for quad in text.chunks(4) {
        let digits: Vec<u8> = quad
            .iter()
            .filter(|&&c| c != b'=')
            .map(|&c| value(c))
            .collect();
        let bits =
            digits.iter().fold(0u32, |acc, &d| (acc << 6) | d as u32) << (6 * (4 - digits.len()));
        out.extend_from_slice(&bits.to_be_bytes()[1..digits.len()]);
    }
    out
}

fn text(bytes: &[u8]) -> &str {
    core::str::from_utf8(bytes).unwrap()
}

/// SHA-256 of the card SVG for fixed inputs. Any change to the art changes
/// these; regenerate them only for an intended, reviewed change.
#[test]
fn golden_cards_are_stable() {
    let env = Env::default();
    for (network, id, case, expected) in [
        (
            "local",
            1,
            Case::Safe,
            "b69609459b0c21a970636c33bb7f8407e0eb306a0416f1c5864c0dbb357e4090",
        ),
        (
            "local",
            42,
            Case::Safe,
            "c0e2c389d208605fdd639e134fb62f92cac5211878a7f87cae201573bbd9a083",
        ),
        (
            "local",
            42,
            Case::Moderate,
            "3ce441a3d26fb0c531802f3cb0acf577d89d031e7218581e9da83d5688dc911a",
        ),
        (
            "local",
            42,
            Case::Near,
            "2c8a603c96721a7ce6b663394d410d0fc85b643ad2093fcf6b82e463d6d2c543",
        ),
        (
            "local",
            42,
            Case::Zombie,
            "b4cf55ebad69f714d88e0d596ece4b47a710879db7bd9eea196ffe118bfc8fdc",
        ),
        (
            "local",
            999,
            Case::Moderate,
            "79b9e2f5f43e79edf22cc664d9de71ca20f5210d548a79cceaa0cb45fde8e320",
        ),
        (
            "local",
            4294967295,
            Case::Near,
            "7df2a52e9046246a2399133f9e974c30300f678d4c92043401c6202f54597c53",
        ),
        (
            "testnet",
            7,
            Case::Safe,
            "fe9320469db90363f0b2c237647fb33301a27408c2743264444554915febcb51",
        ),
        (
            "mainnet",
            42,
            Case::Safe,
            "f2df0c50572d88c1c921bbfc60cc11a1aad7b6651e97d20b11b5b8ce1e4e3806",
        ),
        (
            "mainnet",
            1234,
            Case::Zombie,
            "58879d7871e332c65254e6678127483b270d9d4073a1c649009a77bc62213a6b",
        ),
    ] {
        assert_eq!(
            hex(&env, &svg(&card(network, id, case))),
            expected,
            "{network} #{id}"
        );
    }
}

#[test]
fn cards_are_vector_only_with_one_font_and_a_centred_sun() {
    for (network, id, case) in [
        ("local", 1, Case::Safe),
        ("testnet", 7, Case::Moderate),
        ("mainnet", 1234, Case::Zombie),
        ("local", 4294967295, Case::Near),
    ] {
        let image = svg(&card(network, id, case));
        let document = text(&image);
        // No embedded fonts, raster images or data URIs, and a single font.
        for absent in ["@font-face", "<image", "data:", "class=", "Funnel"] {
            assert!(!document.contains(absent), "{network} #{id}: {absent}");
        }
        assert_eq!(document.matches("font-family").count(), 1);
        // The sun, its glow and its flare are centred on the panel.
        assert!(document.contains("id=\"stage\" gradientUnits=\"userSpaceOnUse\" cx=\"268\""));
        assert!(document.contains("<circle cx=\"268\" cy=\""));
        assert!(document.contains("<ellipse cx=\"268\" cy=\""));
        // Small enough to leave plenty of headroom for wallets and indexers.
        assert!(
            image.len() < 32 * 1024,
            "{network} #{id}: {} bytes",
            image.len()
        );
    }
}

#[test]
fn sky_follows_the_app_risk_bands() {
    let at = |ratio: Option<i128>, zombie: bool| {
        let mut value = card("local", 1, Case::Safe);
        value.collateral_ratio = ratio;
        value.zombie = zombie;
        value.sky()
    };
    let near_limit = RATE_SCALE * 121 / 100; // ceil(110% * 1.1)
    assert_eq!(at(Some(near_limit - 1), false), Sky::Red);
    assert_eq!(at(Some(near_limit), false), Sky::Amber);
    assert_eq!(at(Some(CCR - 1), false), Sky::Amber);
    assert_eq!(at(Some(CCR), false), Sky::Sunrise);
    assert_eq!(at(None, false), Sky::Sunrise);
    assert_eq!(at(None, true), Sky::Amber);
    assert_eq!(at(Some(CCR), true), Sky::Amber);
    assert_eq!(at(Some(near_limit - 1), true), Sky::Red);
}

#[test]
fn values_are_formatted_like_the_app() {
    let printed = |write: &dyn Fn(&mut Vec<u8>)| {
        let mut out = Vec::new();
        write(&mut out);
        StdString::from_utf8(out).unwrap()
    };
    let mut value = card("local", 1, Case::Safe);
    value.collateral = 12_345_650_000;
    value.debt = 4_995_000;
    value.annual_interest_rate = RATE_SCALE * 55 / 1000;
    assert_eq!(printed(&|out| value.collateral(out)), "1234.57");
    assert_eq!(printed(&|out| value.debt(out)), "0.50");
    assert_eq!(printed(&|out| value.interest_rate(out)), "5.5");
    value.annual_interest_rate = RATE_SCALE * 525 / 10_000;
    assert_eq!(printed(&|out| value.interest_rate(out)), "5.25");
    value.annual_interest_rate = RATE_SCALE * 5 / 100;
    assert_eq!(printed(&|out| value.interest_rate(out)), "5");
    assert_eq!(printed(&|out| value.owner(out)), "GBOW…AAAA");
    assert_eq!(value.status_label(), "Active");
    value.zombie = true;
    assert_eq!(value.status_label(), "Below min debt");

    // JavaScript `Math.round(v * 10) / 10` and `toFixed(2)`, ties included.
    for (value, expected) in [
        (-fixed::ratio(4, 100), "0"),
        (-fixed::ratio(6, 100), "-0.1"),
        (fixed::ratio(1225, 100), "12.3"),
        (-fixed::ratio(1225, 100), "-12.2"),
        (fixed::int(268), "268"),
    ] {
        assert_eq!(printed(&|out| out.coord(value)), expected);
    }
    assert_eq!(printed(&|out| out.fixed2(fixed::ratio(375, 1000))), "0.38");
    assert_eq!(printed(&|out| out.fixed2(fixed::ratio(125, 1000))), "0.13");
    assert_eq!(printed(&|out| out.fixed2(fixed::int(1))), "1.00");
}

#[test]
fn fixed_point_math_tracks_the_float_reference() {
    let close = |value: fixed::Fx, expected: f64| {
        let actual = value as f64 / fixed::ONE as f64;
        assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
    };
    let (sin, cos) = fixed::sin_cos(fixed::ratio(45, 100));
    close(sin, 0.45f64.sin());
    close(cos, 0.45f64.cos());
    let (sin, cos) = fixed::sin_cos(-fixed::ratio(3, 10));
    close(sin, (-0.3f64).sin());
    close(cos, (-0.3f64).cos());
    for x in [1e-9, 0.001, 0.25, 0.5, 0.999_999] {
        close(
            fixed::pow_six_fifths((x * fixed::ONE as f64) as fixed::Fx),
            x.powf(1.2),
        );
    }
    assert_eq!(fixed::pow_six_fifths(0), 0);
    close(fixed::sqrt(fixed::int(2)), 2f64.sqrt());
}

#[contract]
struct MockBranchManager;

#[contractimpl]
impl MockBranchManager {
    pub fn __constructor(env: Env, price_feed: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "feed"), &price_feed);
    }

    pub fn price_feed(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "feed"))
            .unwrap()
    }

    pub fn risk_parameters(_env: Env) -> RiskParameters {
        RiskParameters {
            minimum_collateral_ratio: MCR,
            critical_collateral_ratio: CCR,
            shutdown_collateral_ratio: RATE_SCALE,
            batch_collateral_ratio_buffer: 0,
            minimum_debt: 0,
            debt_cap: 0,
            minimum_annual_interest_rate: 0,
            maximum_annual_interest_rate: 0,
            maximum_annual_batch_fee: 0,
            minimum_rate_change_period: 0,
            rate_change_cooldown: 0,
            upfront_interest_period: 0,
            stability_pool_yield_split: 0,
            liquidation_penalty_sp: 0,
            liquidation_penalty_redist: 0,
            collateral_gas_comp_divisor: 0,
            collateral_gas_comp_cap: 0,
            minimum_stability_pool_balance: 0,
            urgent_redemption_bonus: 0,
            redemption_fee_floor: 0,
        }
    }
}

/// `price` and `last_good_price` return the stored values, or fail when unset.
#[contract]
struct MockPriceFeed;

#[contractimpl]
impl MockPriceFeed {
    pub fn set(env: Env, price: Option<i128>, last_good: Option<i128>) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "price"), &price);
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "good"), &last_good);
    }

    pub fn price(env: Env) -> PriceData {
        let price: Option<i128> = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "price"))
            .unwrap();
        PriceData {
            price: price.unwrap(),
            updated_at: 0,
        }
    }

    pub fn last_good_price(env: Env) -> PriceData {
        let price: Option<i128> = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "good"))
            .unwrap();
        PriceData {
            price: price.unwrap(),
            updated_at: 0,
        }
    }
}

struct Fixture {
    renderer: TroveNftRendererClient<'static>,
    feed: MockPriceFeedClient<'static>,
    owner: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    let feed = env.register(MockPriceFeed, ());
    let branch = env.register(MockBranchManager, (&feed,));
    let renderer = env.register(TroveNftRenderer, (&branch,));
    let feed = MockPriceFeedClient::new(&env, &feed);
    feed.set(&Some(Case::Safe.price()), &Some(Case::Near.price()));
    Fixture {
        renderer: TroveNftRendererClient::new(&env, &renderer),
        feed,
        owner: Address::generate(&env),
    }
}

fn latest(id: u32, status: TroveStatus) -> LatestTrove {
    LatestTrove {
        trove: Trove {
            id,
            collateral: 900 * UNIT,
            debt: 90 * UNIT,
            stake: 900 * UNIT,
            status,
            created_at: 0,
            updated_at: 0,
            last_debt_update_at: 0,
            last_rate_change_at: 0,
            annual_interest_rate: RATE_SCALE * 5 / 100,
            batch_manager: None,
            batch_debt_shares: 0,
            reward_snapshot_collateral: 0,
            reward_snapshot_debt: 0,
        },
        entire_collateral: 1_000 * UNIT,
        entire_debt: 100 * UNIT,
        redistributed_collateral_gain: 100 * UNIT,
        redistributed_debt_gain: 0,
        accrued_interest: 10 * UNIT,
        accrued_batch_management_fee: 0,
        weighted_recorded_debt: 0,
    }
}

/// Splits `data:application/json;base64,…` into the JSON and decoded SVG.
fn open(uri: &soroban_sdk::String) -> (StdString, Vec<u8>) {
    let mut bytes = std::vec![0u8; uri.len() as usize];
    uri.copy_into_slice(&mut bytes);
    let json = decode_base64(
        bytes
            .strip_prefix(b"data:application/json;base64,")
            .unwrap(),
    );
    let json = StdString::from_utf8(json).unwrap();
    let start = json.find("data:image/svg+xml;base64,").unwrap() + 26;
    let end = start + json[start..].find('"').unwrap();
    let image = decode_base64(&json.as_bytes()[start..end]);
    (json, image)
}

#[test]
fn token_uri_is_base64_json_with_the_live_card_inline() {
    let fixture = setup();
    let uri = fixture
        .renderer
        .token_uri(&42, &fixture.owner, &latest(42, TroveStatus::Active));
    let (json, image) = open(&uri);

    let owner = fixture.owner.to_string();
    let mut strkey = std::vec![0u8; owner.len() as usize];
    owner.copy_into_slice(&mut strkey);
    let mut expected = card("local", 42, Case::Safe);
    expected.owner = &strkey;
    assert_eq!(text(&image), text(&svg(&expected)));
    assert!(json.starts_with(
        "{\"name\":\"Lucent XLM Trove #42\",\"description\":\"Ownership certificate for Lucent XLM trove #42 on Stellar local."
    ));
    assert!(json.ends_with(
        "\"attributes\":[{\"trait_type\":\"Status\",\"value\":\"Active\"},\
{\"trait_type\":\"Collateral (XLM)\",\"value\":\"1000.00\"},\
{\"trait_type\":\"Debt (starUSD)\",\"value\":\"100.00\"},\
{\"trait_type\":\"Interest Rate\",\"value\":\"5%\"},\
{\"trait_type\":\"Collateral Ratio\",\"value\":\"250%\"}]}"
    ));
    assert!(!json.contains("http"));
}

#[test]
fn price_failure_falls_back_to_last_good_price_then_omits_the_ratio() {
    let fixture = setup();
    let read = || {
        let uri = fixture
            .renderer
            .token_uri(&7, &fixture.owner, &latest(7, TroveStatus::Zombie));
        open(&uri).0
    };

    fixture.feed.set(&None, &Some(Case::Near.price()));
    let json = read();
    assert!(json.contains("{\"trait_type\":\"Status\",\"value\":\"Below min debt\"}"));
    assert!(json.contains("{\"trait_type\":\"Collateral Ratio\",\"value\":\"115%\"}"));

    fixture.feed.set(&None, &None);
    assert!(!read().contains("Collateral Ratio"));
}

#[test]
fn only_open_troves_matching_the_token_render() {
    let fixture = setup();
    for status in [
        TroveStatus::NonExistent,
        TroveStatus::ClosedByOwner,
        TroveStatus::ClosedByLiquidation,
    ] {
        assert_eq!(
            fixture
                .renderer
                .try_token_uri(&3, &fixture.owner, &latest(3, status)),
            Err(Ok(Error::TroveNotOpen))
        );
    }
    assert_eq!(
        fixture
            .renderer
            .try_token_uri(&3, &fixture.owner, &latest(4, TroveStatus::Active)),
        Err(Ok(Error::TroveIdMismatch))
    );
}

#[test]
fn exposes_its_branch_and_version() {
    let fixture = setup();
    assert!(fixture.renderer.branch_manager() != fixture.owner);
    assert_eq!(fixture.renderer.version(), CONTRACT_VERSION);
    fixture.renderer.extend_ttl();
}

#[test]
#[should_panic]
fn constructor_rejects_a_branch_manager_that_is_not_a_contract() {
    let env = Env::default();
    env.register(TroveNftRenderer, (&Address::generate(&env),));
}
