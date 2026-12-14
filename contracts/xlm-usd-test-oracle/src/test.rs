#![cfg(test)]

use super::*;
use crate::constants::INSTANCE_TTL_THRESHOLD;
use protocol_shared::price_feed::PriceFeedClient;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, Deployer as _, Events as _, Ledger,
    },
    Address, Env, Event, IntoVal, Symbol,
};

const INITIAL_PRICE: i128 = PRICE_SCALE / 4;
const MAX_AGE: u64 = 300;

#[contract]
struct MockOracleAdmin;

#[contractimpl]
impl MockOracleAdmin {
    pub fn set_price(env: Env, oracle: Address, new_price: i128) -> PriceData {
        let admin = env.current_contract_address();
        XlmUsdTestOracleClient::new(&env, &oracle).set_price(&admin, &new_price)
    }
}

struct Fixture {
    env: Env,
    oracle_id: Address,
    admin: Address,
    xlm_sac: Address,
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

fn register_oracle(
    env: &Env,
    admin: &Address,
    xlm_sac: &Address,
    price: i128,
    max_age: u64,
) -> Address {
    env.register(XlmUsdTestOracle, (admin, xlm_sac, price, max_age))
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let admin = ledger_account(&env);
    let xlm_sac = stellar_asset(&env);
    let oracle_id = register_oracle(&env, &admin, &xlm_sac, INITIAL_PRICE, MAX_AGE);
    Fixture {
        env,
        oracle_id,
        admin,
        xlm_sac,
    }
}

#[test]
fn initializes_with_normalized_xlm_usd_price() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    let expected = PriceData {
        price: INITIAL_PRICE,
        updated_at: 1_000,
    };

    assert_eq!(client.admin(), fixture.admin);
    assert_eq!(client.asset(), fixture.xlm_sac);
    assert_eq!(client.quote(), Symbol::new(&fixture.env, "USD"));
    assert_eq!(client.decimals(), PRICE_DECIMALS);
    assert_eq!(client.max_age(), MAX_AGE);
    assert_eq!(client.price(), expected);
    assert_eq!(client.last_good_price(), expected);
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);
}

#[test]
fn implements_the_shared_price_feed_interface() {
    let fixture = setup();
    let client = PriceFeedClient::new(&fixture.env, &fixture.oracle_id);

    assert_eq!(client.asset(), fixture.xlm_sac);
    assert_eq!(client.quote(), Symbol::new(&fixture.env, "USD"));
    assert_eq!(client.decimals(), PRICE_DECIMALS);
    assert_eq!(client.max_age(), MAX_AGE);
    assert_eq!(client.price().price, INITIAL_PRICE);
}

#[test]
fn constructor_emits_typed_event() {
    let fixture = setup();
    let expected = PriceFeedInitialized {
        xlm_sac: fixture.xlm_sac,
        admin: fixture.admin,
        initial_price: INITIAL_PRICE,
        updated_at: 1_000,
        max_age: MAX_AGE,
        decimals: PRICE_DECIMALS,
    };

    assert_eq!(
        fixture
            .env
            .events()
            .all()
            .filter_by_contract(&fixture.oracle_id),
        [expected.to_xdr(&fixture.env, &fixture.oracle_id)]
    );
}

#[test]
fn constructor_requires_expected_admin_authorization_tree() {
    let fixture = setup();

    assert_eq!(
        fixture.env.auths(),
        [(
            fixture.admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    fixture.oracle_id,
                    Symbol::new(&fixture.env, "__constructor"),
                    (&fixture.admin, &fixture.xlm_sac, INITIAL_PRICE, MAX_AGE,)
                        .into_val(&fixture.env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
}

#[test]
#[should_panic]
fn constructor_rejects_invalid_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let xlm_sac = stellar_asset(&env);

    register_oracle(&env, &xlm_sac, &xlm_sac, INITIAL_PRICE, MAX_AGE);
}

#[test]
#[should_panic]
fn constructor_rejects_non_sac_asset() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let account = ledger_account(&env);

    register_oracle(&env, &admin, &account, INITIAL_PRICE, MAX_AGE);
}

#[test]
#[should_panic]
fn constructor_rejects_invalid_initial_price() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let xlm_sac = stellar_asset(&env);

    register_oracle(&env, &admin, &xlm_sac, 0, MAX_AGE);
}

#[test]
#[should_panic]
fn constructor_rejects_price_above_bound() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let xlm_sac = stellar_asset(&env);

    register_oracle(&env, &admin, &xlm_sac, MAX_PRICE + 1, MAX_AGE);
}

#[test]
#[should_panic]
fn constructor_rejects_invalid_max_age() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let xlm_sac = stellar_asset(&env);

    register_oracle(&env, &admin, &xlm_sac, INITIAL_PRICE, 0);
}

#[test]
#[should_panic]
fn constructor_rejects_max_age_above_bound() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = ledger_account(&env);
    let xlm_sac = stellar_asset(&env);

    register_oracle(
        &env,
        &admin,
        &xlm_sac,
        INITIAL_PRICE,
        MAX_PRICE_AGE_SECONDS + 1,
    );
}

#[test]
fn admin_updates_price_and_timestamp() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(1_200);
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    let new_price = PRICE_SCALE / 2;
    let expected = PriceData {
        price: new_price,
        updated_at: 1_200,
    };

    assert_eq!(client.set_price(&fixture.admin, &new_price), expected);
    let events = fixture
        .env
        .events()
        .all()
        .filter_by_contract(&fixture.oracle_id);
    assert_eq!(
        events,
        [PriceUpdated {
            price: new_price,
            updated_at: 1_200,
        }
        .to_xdr(&fixture.env, &fixture.oracle_id)]
    );
    assert_eq!(client.price(), expected);
}

#[test]
fn non_admin_cannot_update_price() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    let non_admin = ledger_account(&fixture.env);

    assert_eq!(
        client.try_set_price(&non_admin, &(PRICE_SCALE / 2)),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(client.last_good_price().price, INITIAL_PRICE);
}

#[test]
fn update_rejects_out_of_bounds_prices_without_changing_state() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);

    assert_eq!(
        client.try_set_price(&fixture.admin, &0),
        Err(Ok(Error::InvalidPrice))
    );
    assert_eq!(
        client.try_set_price(&fixture.admin, &-1),
        Err(Ok(Error::InvalidPrice))
    );
    assert_eq!(
        client.try_set_price(&fixture.admin, &(MAX_PRICE + 1)),
        Err(Ok(Error::InvalidPrice))
    );
    assert_eq!(client.last_good_price().price, INITIAL_PRICE);
}

#[test]
fn exact_staleness_boundary_is_valid_and_next_second_is_rejected() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);

    fixture.env.ledger().set_timestamp(1_000 + MAX_AGE);
    assert_eq!(client.price().price, INITIAL_PRICE);

    fixture.env.ledger().set_timestamp(1_000 + MAX_AGE + 1);
    assert_eq!(client.try_price(), Err(Ok(Error::StalePrice)));
    assert_eq!(client.last_good_price().price, INITIAL_PRICE);
}

#[test]
fn stale_deadline_overflow_fails_closed() {
    let fixture = setup();
    fixture.env.ledger().set_timestamp(u64::MAX - MAX_AGE + 1);
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    client.set_price(&fixture.admin, &INITIAL_PRICE);

    assert_eq!(client.try_price(), Err(Ok(Error::ArithmeticOverflow)));
}

#[test]
fn real_contract_admin_authorizes_update_without_auth_mocking() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let admin = env.register(MockOracleAdmin, ());
    let xlm_sac = stellar_asset(&env);
    let oracle_id = register_oracle(&env, &admin, &xlm_sac, INITIAL_PRICE, MAX_AGE);
    env.set_auths(&[]);

    let new_price = PRICE_SCALE / 2;
    let updated = MockOracleAdminClient::new(&env, &admin).set_price(&oracle_id, &new_price);

    assert_eq!(updated.price, new_price);
    assert_eq!(
        XlmUsdTestOracleClient::new(&env, &oracle_id).price(),
        updated
    );
}

#[test]
fn failure_simulation_rejects_non_contract_branch_manager() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    let not_a_contract = ledger_account(&fixture.env);

    assert_eq!(
        client.try_simulate_failure(&fixture.admin, &not_a_contract),
        Err(Ok(Error::InvalidBranchManager))
    );
}

#[test]
fn non_admin_cannot_simulate_terminal_failure() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    let non_admin = ledger_account(&fixture.env);
    let branch_manager = fixture.env.register(MockOracleAdmin, ());

    assert_eq!(
        client.try_simulate_failure(&non_admin, &branch_manager),
        Err(Ok(Error::NotAdmin))
    );
}

#[test]
fn explicit_ttl_maintenance_restores_instance_ttl() {
    let fixture = setup();
    let client = XlmUsdTestOracleClient::new(&fixture.env, &fixture.oracle_id);
    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - INSTANCE_TTL_THRESHOLD + 1);
    let before = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.oracle_id);

    client.extend_ttl();

    let after = fixture
        .env
        .deployer()
        .get_contract_instance_ttl(&fixture.oracle_id);
    assert!(before < INSTANCE_TTL_THRESHOLD);
    assert!(after > before);
    assert!(after >= max_ttl - 1);
}
