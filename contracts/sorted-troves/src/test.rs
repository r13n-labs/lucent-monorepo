use super::*;
use protocol_shared::{ordering::SortedTrovesClient as SharedClient, troves::OrderingHint};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{storage::Persistent as _, Address as _, Ledger},
    Address, Env,
};

#[contract]
struct OrderingOperator;

#[contractimpl]
impl OrderingOperator {
    pub fn insert(env: Env, sorted: Address, trove_id: u32, annual_rate: i128, hint: OrderingHint) {
        SharedClient::new(&env, &sorted).insert(
            &env.current_contract_address(),
            &trove_id,
            &annual_rate,
            &hint,
        );
    }
}

fn hint(previous_id: Option<u32>, next_id: Option<u32>) -> OrderingHint {
    OrderingHint {
        previous_id,
        next_id,
    }
}

fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    let admin = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .issuer()
        .address();
    env.mock_all_auths();
    let sorted = env.register(
        SortedTroves,
        (&protocol_shared::testutils::admin_registry(&env, &admin),),
    );
    let operator = env.register(OrderingOperator, ());
    SortedTrovesClient::new(&env, &sorted).bind_trove_manager(&admin, &operator);
    (env, sorted, operator)
}

#[test]
fn orders_by_rate_then_trove_id_and_updates_links() {
    let (env, sorted, operator) = setup();
    let client = OrderingOperatorClient::new(&env, &operator);
    client.insert(&sorted, &1, &500, &hint(None, None));
    client.insert(&sorted, &2, &300, &hint(None, Some(1)));
    client.insert(&sorted, &3, &500, &hint(Some(1), None));

    let sorted = SortedTrovesClient::new(&env, &sorted);
    assert_eq!(sorted.size(), 3);
    assert_eq!(sorted.head(), Some(2));
    assert_eq!(sorted.next(&2), Some(1));
    assert_eq!(sorted.next(&1), Some(3));
    assert_eq!(sorted.previous(&3), Some(1));
    assert_eq!(sorted.tail(), Some(3));
}

#[test]
fn rejects_wrong_operator_and_preserves_node_on_failed_reinsert() {
    let (env, sorted_address, operator) = setup();
    let operator_client = OrderingOperatorClient::new(&env, &operator);
    operator_client.insert(&sorted_address, &1, &500, &hint(None, None));
    operator_client.insert(&sorted_address, &2, &700, &hint(Some(1), None));
    let sorted = SortedTrovesClient::new(&env, &sorted_address);

    let wrong = Address::generate(&env);
    assert!(sorted
        .try_insert(&wrong, &3, &600, &hint(Some(1), Some(2)))
        .is_err());

    // The replacement hint is inconsistent with the requested lower rate.
    // Returning an error must roll back the preceding remove operation.
    assert!(sorted
        .try_reinsert(&operator, &1, &800, &hint(None, Some(2)))
        .is_err());
    assert!(sorted.contains(&1));
    assert_eq!(sorted.head(), Some(1));
    assert_eq!(sorted.next(&1), Some(2));
    assert_eq!(sorted.tail(), Some(2));
}

#[test]
fn explicit_node_ttl_maintenance_extends_the_ordering_record() {
    let (env, sorted_address, operator) = setup();
    OrderingOperatorClient::new(&env, &operator).insert(
        &sorted_address,
        &1,
        &500,
        &hint(None, None),
    );
    let max_ttl = env.ledger().get().max_entry_ttl;
    env.ledger()
        .set_sequence_number(max_ttl - PERSISTENT_TTL_THRESHOLD + 1);

    let before = env.as_contract(&sorted_address, || {
        env.storage().persistent().get_ttl(&DataKey::Node(1))
    });
    SortedTrovesClient::new(&env, &sorted_address).extend_node_ttl(&1);
    let after = env.as_contract(&sorted_address, || {
        env.storage().persistent().get_ttl(&DataKey::Node(1))
    });

    assert!(after > before);
}
