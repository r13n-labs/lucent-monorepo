use super::*;
use protocol_shared::price_feed::{Sep40Asset, Sep40PriceData};
use xlm_usd_price_feed::{
    OracleSource, PriceFeedConfig, SourcePolicy, XlmUsdPriceFeed, XlmUsdPriceFeedClient,
};

#[contract]
pub struct Feed;

#[contractimpl]
impl Feed {
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage().instance().set(
            &Symbol::new(&env, "quote"),
            &Sep40PriceData { price, timestamp },
        );
    }
    pub fn resolution() -> u32 {
        60
    }
    pub fn decimals() -> u32 {
        14
    }
    pub fn base(env: Env) -> Sep40Asset {
        Sep40Asset::Other(Symbol::new(&env, "USD"))
    }
    pub fn assets(env: Env) -> soroban_sdk::Vec<Sep40Asset> {
        vec![&env, Sep40Asset::Other(Symbol::new(&env, "XLM"))]
    }
    pub fn fail_after(env: Env, reads: u32) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "reads"), &reads);
    }
    pub fn lastprice(env: Env, _asset: Sep40Asset) -> Option<Sep40PriceData> {
        let key = Symbol::new(&env, "reads");
        if let Some(reads) = env.storage().instance().get::<_, u32>(&key) {
            if reads == 0 {
                return None;
            }
            env.storage().instance().set(&key, &(reads - 1));
        }
        env.storage().instance().get(&Symbol::new(&env, "quote"))
    }
}

pub fn register(
    env: &Env,
    registry: &Address,
    collateral: &Address,
) -> (Address, Option<(Address, Address)>) {
    let primary = env.register(Feed, ());
    let secondary = env.register(Feed, ());
    FeedClient::new(env, &primary).set(&(100 * PRICE_SCALE), &env.ledger().timestamp());
    FeedClient::new(env, &secondary).set(&(101 * PRICE_SCALE), &env.ledger().timestamp());
    let source = |oracle: &Address, max_age| OracleSource {
        oracle: oracle.clone(),
        expected_base: Sep40Asset::Other(Symbol::new(env, "USD")),
        query_asset: Sep40Asset::Other(Symbol::new(env, "XLM")),
        decimals: 14,
        max_age,
    };
    let config = PriceFeedConfig {
        primary: source(&primary, 720),
        source_policy: SourcePolicy::Dual(source(&secondary, 45000)),
    };
    (
        env.register(XlmUsdPriceFeed, (registry, collateral, &config)),
        Some((primary, secondary)),
    )
}

fn redeem(
    f: &Fixture,
    owner: &Address,
    amount: i128,
) -> collateral_registry::RegistryRedemptionResult {
    f.env.set_auths(&[]);
    f.env.cost_estimate().budget().reset_unlimited();
    CollateralRegistryClient::new(&f.env, &f.registry)
        .mock_auths(&[MockAuth {
            address: owner,
            invoke: &MockAuthInvoke {
                contract: &f.registry,
                fn_name: "redeem_collateral",
                args: (owner, amount, RATE_SCALE, 1_u32).into_val(&f.env),
                sub_invokes: &[MockAuthInvoke {
                    contract: &f.star_usd,
                    fn_name: "transfer",
                    args: (owner, MuxedAddress::from(f.registry.clone()), amount).into_val(&f.env),
                    sub_invokes: &[],
                }],
            },
        }])
        .redeem_collateral(owner, &amount, &RATE_SCALE, &1)
}

#[test]
fn redemption_fetches_its_own_price_and_rejects_direct_quote_spoofing() {
    for (primary, secondary, expected) in [
        (100, 101, 101),
        (100, 102, 102),
        (100, 103, 100),
        (0, 101, 101),
        (100, 0, 100),
    ] {
        let f = setup_with_price_feed(false, true, true);
        let owner = Address::generate(&f.env);
        let other = Address::generate(&f.env);
        let bo = BorrowerOperationsClient::new(&f.env, &f.borrower_operations);
        mint_collateral(&f, &owner, 30 * UNIT);
        let first = bo.open_trove(&open_request(
            &owner,
            30 * UNIT,
            1000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ));
        mint_collateral(&f, &other, 30 * UNIT);
        bo.open_trove(&open_request(
            &other,
            30 * UNIT,
            1000 * UNIT,
            RATE_SCALE / 10,
            OrderingHint {
                previous_id: Some(first.id),
                next_id: None,
            },
        ));
        let (a, b) = f.sources.as_ref().unwrap();
        FeedClient::new(&f.env, a).set(&(primary * PRICE_SCALE), &f.env.ledger().timestamp());
        FeedClient::new(&f.env, b).set(&(secondary * PRICE_SCALE), &f.env.ledger().timestamp());
        f.env.set_auths(&[]);
        let branch = BranchManagerClient::new(&f.env, &f.branch_manager);
        let quote = branch.redemption_state();
        assert_eq!(branch.redemption_price(), expected * PRICE_SCALE);
        assert_eq!(
            quote.price,
            if primary == 0 {
                secondary
            } else if secondary == 0 {
                primary
            } else {
                primary.min(secondary)
            } * PRICE_SCALE
        );
        assert!(branch
            .try_redeem_collateral(
                &f.registry,
                &owner,
                &(100 * UNIT),
                &(100 * PRICE_SCALE),
                &0,
                &1
            )
            .is_err());
        let result = redeem(&f, &owner, 100 * UNIT);
        assert_eq!(result.redeemed_debt, 100 * UNIT);
        let gross = result.redeemed_debt * PRICE_SCALE / (expected * PRICE_SCALE);
        assert_eq!(result.collateral_sent + result.collateral_fee, gross);
        assert_eq!(branch.shutdown_time(), 0);
    }
}

#[test]
fn redemption_eligibility_uses_normal_price_and_both_failures_commit_shutdown() {
    let f = setup_with_price_feed(false, true, true);
    let low = Address::generate(&f.env);
    let high = Address::generate(&f.env);
    let bo = BorrowerOperationsClient::new(&f.env, &f.borrower_operations);
    mint_collateral(&f, &low, 16 * UNIT);
    let first = bo.open_trove(&open_request(
        &low,
        16 * UNIT,
        1000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    mint_collateral(&f, &high, 100 * UNIT);
    let second = bo.open_trove(&open_request(
        &high,
        100 * UNIT,
        1000 * UNIT,
        RATE_SCALE / 10,
        OrderingHint {
            previous_id: Some(first.id),
            next_id: None,
        },
    ));
    let manager = TroveManagerClient::new(&f.env, &f.trove_manager);
    let before = manager.latest_trove(&first.id);
    let normal = before.entire_debt * PRICE_SCALE / before.entire_collateral - 1;
    let redemption = normal * 101 / 100;
    assert!(before.entire_collateral * normal / PRICE_SCALE < before.entire_debt);
    assert!(before.entire_collateral * redemption / PRICE_SCALE > before.entire_debt);
    let (a, b) = f.sources.as_ref().unwrap();
    FeedClient::new(&f.env, a).set(&normal, &f.env.ledger().timestamp());
    FeedClient::new(&f.env, b).set(&redemption, &f.env.ledger().timestamp());
    let result = redeem(&f, &high, 100 * UNIT);
    assert_eq!(result.redeemed_debt, 0);
    assert_eq!(
        manager.latest_trove(&first.id).entire_debt,
        before.entire_debt
    );
    assert_eq!(manager.latest_trove(&second.id).entire_debt, second.debt);
    FeedClient::new(&f.env, a).set(&0, &f.env.ledger().timestamp());
    FeedClient::new(&f.env, b).set(&0, &f.env.ledger().timestamp());
    let zero = redeem(&f, &high, 100 * UNIT);
    assert_eq!(zero.redeemed_debt, 0);
    let branch = BranchManagerClient::new(&f.env, &f.branch_manager);
    assert_eq!(branch.shutdown_time(), f.env.ledger().timestamp());
    assert_eq!(branch.shutdown_price(), normal);
    assert!(XlmUsdPriceFeedClient::new(&f.env, &f.price_feed).is_terminal());
}

#[test]
fn source_failure_during_payout_finishes_redemption_and_preserves_shutdown() {
    for both_fail in [false, true] {
        let f = setup_with_price_feed(false, true, true);
        let owner = Address::generate(&f.env);
        mint_collateral(&f, &owner, 30 * UNIT);
        let trove = BorrowerOperationsClient::new(&f.env, &f.borrower_operations).open_trove(
            &open_request(
                &owner,
                30 * UNIT,
                1000 * UNIT,
                RATE_SCALE / 20,
                empty_hint(),
            ),
        );
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + 300);
        let manager = TroveManagerClient::new(&f.env, &f.trove_manager);
        let before = manager.latest_trove(&trove.id);
        assert!(before.accrued_interest > 0);
        let (a, b) = f.sources.as_ref().unwrap();
        FeedClient::new(&f.env, a).fail_after(&1);
        if both_fail {
            FeedClient::new(&f.env, b).fail_after(&1);
        }
        let star_usd = TokenClient::new(&f.env, &f.star_usd);
        let balance = star_usd.balance(&owner);
        let collateral = TokenClient::new(&f.env, &f.collateral).balance(&owner);
        let result = redeem(&f, &owner, 100 * UNIT);
        let branch = BranchManagerClient::new(&f.env, &f.branch_manager);
        assert_eq!(result.redeemed_debt, 100 * UNIT);
        assert_eq!(
            result.collateral_sent + result.collateral_fee,
            100 * UNIT / if both_fail { 100 } else { 101 }
        );
        assert_eq!(star_usd.balance(&owner), balance - result.redeemed_debt);
        assert_eq!(
            TokenClient::new(&f.env, &f.collateral).balance(&owner),
            collateral + result.collateral_sent
        );
        assert_eq!(
            manager.latest_trove(&trove.id).entire_debt,
            before.entire_debt - result.redeemed_debt
        );
        if both_fail {
            assert_eq!(branch.shutdown_time(), f.env.ledger().timestamp());
            assert_eq!(branch.shutdown_price(), 100 * PRICE_SCALE);
            assert!(XlmUsdPriceFeedClient::new(&f.env, &f.price_feed).is_terminal());
            assert_eq!(redeem(&f, &owner, 100 * UNIT).redeemed_debt, 0);
            assert_eq!(star_usd.balance(&owner), balance - result.redeemed_debt);
        } else {
            assert_eq!(branch.shutdown_time(), 0);
        }
        assert_eq!(star_usd.balance(&f.registry), 0);
    }
}

#[test]
fn shutdown_uses_live_normal_price_with_one_or_two_sources_until_both_fail() {
    let f = setup_with_price_feed(false, true, true);
    let owner = Address::generate(&f.env);
    mint_collateral(&f, &owner, 20 * UNIT);
    BorrowerOperationsClient::new(&f.env, &f.borrower_operations).open_trove(&open_request(
        &owner,
        20 * UNIT,
        1000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    let (a, b) = f.sources.as_ref().unwrap();
    FeedClient::new(&f.env, a).set(&(49 * PRICE_SCALE), &f.env.ledger().timestamp());
    FeedClient::new(&f.env, b).set(&(49 * PRICE_SCALE), &f.env.ledger().timestamp());
    f.env.set_auths(&[]);
    f.env.cost_estimate().budget().reset_unlimited();
    let branch = BranchManagerClient::new(&f.env, &f.branch_manager);
    assert_eq!(branch.shutdown(), f.env.ledger().timestamp());
    let debt = branch.total_debt();
    assert_eq!(branch.shutdown_price(), 49 * PRICE_SCALE);

    for (primary, secondary, expected, terminal) in [
        (100, 101, 100, false),
        (0, 80, 80, false),
        (30, 0, 30, false),
        (0, 0, 30, true),
        (100, 101, 30, true),
    ] {
        f.env.cost_estimate().budget().reset_unlimited();
        FeedClient::new(&f.env, a).set(&(primary * PRICE_SCALE), &f.env.ledger().timestamp());
        FeedClient::new(&f.env, b).set(&(secondary * PRICE_SCALE), &f.env.ledger().timestamp());
        assert_eq!(
            branch.total_collateral_ratio(),
            protocol_shared::math::collateral_ratio(
                &f.env,
                20 * UNIT,
                debt,
                expected * PRICE_SCALE,
            )
            .unwrap()
        );
        assert_eq!(branch.shutdown_price(), expected * PRICE_SCALE);
        assert_eq!(
            XlmUsdPriceFeedClient::new(&f.env, &f.price_feed).is_terminal(),
            terminal
        );
        assert_eq!(branch.shutdown_time(), f.env.ledger().timestamp());
        assert!(!branch.minting_debt_allowed());
        assert!(f.env.auths().is_empty());
    }
}
