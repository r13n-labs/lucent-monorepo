use super::*;
use protocol_shared::{
    nft::TroveNftClient as SharedTroveNftClient,
    troves::{LatestTrove, Trove, TroveStatus},
};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _, Ledger},
    Address, BytesN, Env, Event, IntoVal, String, Symbol,
};

#[contract]
struct MockTroveManager;

#[contractimpl]
impl MockTroveManager {
    pub fn matches_ownership_components(
        _env: Env,
        _borrower_operations: Address,
        _trove_nft: Address,
    ) -> bool {
        true
    }

    pub fn mint(env: Env, nft: Address, to: Address, token_id: u32) {
        SharedTroveNftClient::new(&env, &nft).mint(&env.current_contract_address(), &to, &token_id);
    }

    pub fn burn(env: Env, nft: Address, token_id: u32) {
        SharedTroveNftClient::new(&env, &nft).burn(&env.current_contract_address(), &token_id);
    }

    pub fn latest_trove(env: Env, trove_id: u32) -> LatestTrove {
        if fails(&env) {
            panic!("trove read failed");
        }
        latest_trove(trove_id)
    }
}

fn fails(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&Symbol::new(env, "fail"))
        .unwrap_or(false)
}

fn set_fails(env: &Env, contract: &Address, value: bool) {
    env.as_contract(contract, || {
        env.storage()
            .instance()
            .set(&Symbol::new(env, "fail"), &value)
    });
}

fn latest_trove(id: u32) -> LatestTrove {
    LatestTrove {
        trove: Trove {
            id,
            collateral: 10_000_000_000,
            debt: 1_000_000_000,
            stake: 10_000_000_000,
            status: TroveStatus::Active,
            created_at: 0,
            updated_at: 0,
            last_debt_update_at: 0,
            last_rate_change_at: 0,
            annual_interest_rate: 5_000_000_000_000,
            batch_manager: None,
            batch_debt_shares: 0,
            reward_snapshot_collateral: 0,
            reward_snapshot_debt: 0,
        },
        entire_collateral: 10_000_000_000,
        entire_debt: 1_000_000_000,
        redistributed_collateral_gain: 0,
        redistributed_debt_gain: 0,
        accrued_interest: 0,
        accrued_batch_management_fee: 0,
        weighted_recorded_debt: 0,
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct RenderRequest {
    token_id: u32,
    owner: Address,
    trove: LatestTrove,
}

/// Answers `trove_nft` like a bound BranchManager; unbound, it fails.
#[contract]
struct MockBranchManager;

#[contractimpl]
impl MockBranchManager {
    pub fn __constructor(env: Env, trove_nft: Option<Address>) {
        if let Some(trove_nft) = trove_nft {
            env.storage()
                .instance()
                .set(&Symbol::new(&env, "trove_nft"), &trove_nft);
        }
    }

    pub fn trove_nft(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "trove_nft"))
            .expect("roles not bound")
    }
}

/// Records what TroveNFT passes and returns a fixed document.
#[contract]
struct MockRenderer;

#[contractimpl]
impl MockRenderer {
    pub fn __constructor(env: Env, branch_manager: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "branch_manager"), &branch_manager);
    }

    pub fn branch_manager(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "branch_manager"))
            .unwrap()
    }

    pub fn token_uri(env: Env, token_id: u32, owner: Address, trove: LatestTrove) -> String {
        if fails(&env) {
            panic!("render failed");
        }
        env.storage().instance().set(
            &Symbol::new(&env, "request"),
            &RenderRequest {
                token_id,
                owner,
                trove,
            },
        );
        String::from_str(&env, "data:application/json;base64,e30=")
    }

    pub fn request(env: Env) -> Option<RenderRequest> {
        env.storage().instance().get(&Symbol::new(&env, "request"))
    }
}

/// A renderer whose BranchManager names `trove_nft`.
fn deploy_renderer(env: &Env, trove_nft: Option<&Address>) -> Address {
    let branch_manager = env.register(MockBranchManager, (trove_nft.cloned(),));
    env.register(MockRenderer, (branch_manager,))
}

#[contracttype]
#[derive(Clone)]
enum ReceiverKey {
    LastTransfer,
    RejectTransfers,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
enum MockReceiverError {
    TransferRejected = 1,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct TransferRecord {
    operator: Address,
    trove_id: u32,
    from: Address,
    to: Address,
}

#[contract]
struct MockBorrowerOperations;

#[contractimpl]
impl MockBorrowerOperations {
    pub fn on_trove_transfer(
        env: Env,
        operator: Address,
        trove_id: u32,
        from: Address,
        to: Address,
    ) {
        operator.require_auth();
        if env
            .storage()
            .instance()
            .get::<_, bool>(&ReceiverKey::RejectTransfers)
            .unwrap_or(false)
        {
            panic_with_error!(&env, MockReceiverError::TransferRejected);
        }
        env.storage().instance().set(
            &ReceiverKey::LastTransfer,
            &TransferRecord {
                operator,
                trove_id,
                from,
                to,
            },
        );
    }

    pub fn last_transfer(env: Env) -> Option<TransferRecord> {
        env.storage().instance().get(&ReceiverKey::LastTransfer)
    }

    pub fn set_reject_transfers(env: Env, reject: bool) {
        env.storage()
            .instance()
            .set(&ReceiverKey::RejectTransfers, &reject);
    }
}

struct Fixture {
    env: Env,
    nft: Address,
    trove_manager: Address,
    borrower_operations: Address,
    admin: Address,
}

fn account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn deploy_nft(env: &Env, admin: &Address) -> Address {
    env.register(
        TroveNft,
        (
            &protocol_shared::testutils::admin_registry(env, admin),
            &String::from_str(env, "https://test.lucent.money/trove/"),
            &String::from_str(env, "Lucent Test Trove"),
            &String::from_str(env, "LUCENTPOS"),
        ),
    )
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let trove_manager = env.register(MockTroveManager, ());
    let borrower_operations = env.register(MockBorrowerOperations, ());
    let nft = deploy_nft(&env, &admin);
    TroveNftClient::new(&env, &nft).bind_roles(
        &admin,
        &Roles {
            trove_manager: trove_manager.clone(),
            borrower_operations: borrower_operations.clone(),
        },
    );
    Fixture {
        env,
        nft,
        trove_manager,
        borrower_operations,
        admin,
    }
}

#[test]
fn binding_rejects_duplicate_or_nonmatching_role_contracts() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let trove_manager = env.register(MockTroveManager, ());
    let borrower_operations = env.register(MockBorrowerOperations, ());
    let nft = deploy_nft(&env, &admin);
    let client = TroveNftClient::new(&env, &nft);

    assert_eq!(
        client.try_bind_roles(
            &admin,
            &Roles {
                trove_manager: trove_manager.clone(),
                borrower_operations: trove_manager,
            },
        ),
        Err(Ok(Error::InvalidRole))
    );
    assert_eq!(
        client.try_bind_roles(
            &admin,
            &Roles {
                trove_manager: borrower_operations,
                borrower_operations: env.register(MockTroveManager, ()),
            },
        ),
        Err(Ok(Error::InvalidRoleConfiguration))
    );
    assert!(!client.roles_bound());
}

#[test]
fn constructor_requires_the_exact_admin_authorization_tree() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = account(&env);
    let base_uri = String::from_str(&env, "https://test.lucent.money/trove/");
    let name = String::from_str(&env, "Lucent Test Trove");
    let symbol = String::from_str(&env, "LUCENTPOS");
    let admin_registry = protocol_shared::testutils::admin_registry(&env, &admin);
    let nft = env.register(TroveNft, (&admin_registry, &base_uri, &name, &symbol));

    assert_eq!(
        env.auths(),
        [(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    nft,
                    Symbol::new(&env, "__constructor"),
                    (&admin_registry, &base_uri, &name, &symbol).into_val(&env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
}

#[test]
#[should_panic]
fn constructor_rejects_a_stellar_asset_as_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let invalid_admin = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    env.register(
        TroveNft,
        (
            &protocol_shared::testutils::admin_registry(&env, &invalid_admin),
            &String::from_str(&env, "https://test.lucent.money/trove/"),
            &String::from_str(&env, "Lucent Test Trove"),
            &String::from_str(&env, "LUCENTPOS"),
        ),
    );
}

#[test]
fn exposes_standard_metadata_and_permanently_binds_branch_roles() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);

    assert_eq!(client.admin(), fixture.admin);
    assert!(client.roles_bound());
    assert_eq!(client.trove_manager(), fixture.trove_manager);
    assert_eq!(client.borrower_operations(), fixture.borrower_operations);
    assert!(client.matches_components(&fixture.trove_manager, &fixture.borrower_operations));
    assert_eq!(
        client.name(),
        String::from_str(&fixture.env, "Lucent Test Trove")
    );
    assert_eq!(client.symbol(), String::from_str(&fixture.env, "LUCENTPOS"));
    assert_eq!(
        client.base_uri(),
        String::from_str(&fixture.env, "https://test.lucent.money/trove/")
    );
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(client.storage_version(), STORAGE_VERSION);

    assert!(client
        .try_bind_roles(
            &fixture.admin,
            &Roles {
                trove_manager: fixture.trove_manager.clone(),
                borrower_operations: fixture.borrower_operations.clone(),
            },
        )
        .is_err());
    assert_eq!(
        client.try_bind_roles(
            &account(&fixture.env),
            &Roles {
                trove_manager: fixture.trove_manager,
                borrower_operations: fixture.borrower_operations,
            },
        ),
        Err(Ok(Error::NotAdmin))
    );
}

#[test]
fn upgrades_are_admin_only_cancelable_and_timelocked() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let wrong_admin = account(&fixture.env);
    let hash = BytesN::from_array(&fixture.env, &[1; 32]);
    let wrong_hash = BytesN::from_array(&fixture.env, &[2; 32]);
    let zero_hash = BytesN::from_array(&fixture.env, &[0; 32]);
    fixture.env.ledger().set_timestamp(1_000);

    assert_eq!(
        client.try_propose_upgrade(&wrong_admin, &hash),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.try_propose_upgrade(&fixture.admin, &zero_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    client.propose_upgrade(&fixture.admin, &hash);
    assert_eq!(client.pending_upgrade().unwrap().wasm_hash, hash);
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &wrong_hash),
        Err(Ok(Error::InvalidUpgradeWasmHash))
    );
    assert_eq!(
        client.try_execute_upgrade(&fixture.admin, &hash),
        Err(Ok(Error::UpgradeTimelockNotElapsed))
    );
    client.cancel_upgrade(&fixture.admin);
    assert_eq!(client.pending_upgrade(), None);
}

#[test]
fn only_trove_manager_mints_and_burns_unique_nonzero_trove_ids() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let owner = account(&fixture.env);
    let wrong_operator = Address::generate(&fixture.env);

    assert!(client.try_mint(&wrong_operator, &owner, &1).is_err());
    assert!(client.try_mint(&fixture.trove_manager, &owner, &0).is_err());

    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).mint(
        &fixture.nft,
        &owner,
        &1,
    );
    assert_eq!(client.owner_of(&1), owner);
    assert_eq!(client.balance(&owner), 1);
    assert!(client.try_mint(&fixture.trove_manager, &owner, &1).is_err());
    assert_eq!(client.balance(&owner), 1);

    assert!(client.try_burn(&wrong_operator, &1).is_err());
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).burn(&fixture.nft, &1);
    assert_eq!(client.balance(&owner), 0);
    assert!(client.try_owner_of(&1).is_err());
}

#[test]
fn standard_transfer_changes_owner_and_notifies_borrower_operations() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let from = account(&fixture.env);
    let to = account(&fixture.env);
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).mint(&fixture.nft, &from, &7);

    client.transfer(&from, &to, &7);

    assert_eq!(client.owner_of(&7), to);
    assert_eq!(client.balance(&from), 0);
    assert_eq!(client.balance(&to), 1);
    assert_eq!(
        MockBorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
            .last_transfer(),
        Some(TransferRecord {
            operator: fixture.nft,
            trove_id: 7,
            from,
            to,
        })
    );
}

#[test]
fn approved_transfer_from_changes_owner_clears_approval_and_notifies() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let from = account(&fixture.env);
    let to = account(&fixture.env);
    let spender = account(&fixture.env);
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).mint(&fixture.nft, &from, &9);

    let live_until_ledger = fixture.env.ledger().sequence() + 100;
    client.approve(&from, &spender, &9, &live_until_ledger);
    assert_eq!(client.get_approved(&9), Some(spender.clone()));

    client.transfer_from(&spender, &from, &to, &9);

    assert_eq!(client.owner_of(&9), to);
    assert_eq!(client.get_approved(&9), None);
    assert_eq!(
        MockBorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
            .last_transfer(),
        Some(TransferRecord {
            operator: fixture.nft,
            trove_id: 9,
            from,
            to,
        })
    );
}

#[test]
fn operator_approval_supports_transfer_revocation_and_expiry() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let owner = account(&fixture.env);
    let first_recipient = account(&fixture.env);
    let second_recipient = account(&fixture.env);
    let operator = account(&fixture.env);
    let manager = MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    manager.mint(&fixture.nft, &owner, &10);
    manager.mint(&fixture.nft, &owner, &11);

    let current_ledger = fixture.env.ledger().sequence();
    client.approve_for_all(&owner, &operator, &(current_ledger + 100));
    assert!(client.is_approved_for_all(&owner, &operator));
    client.transfer_from(&operator, &owner, &first_recipient, &10);
    assert_eq!(client.owner_of(&10), first_recipient);

    client.approve_for_all(&owner, &operator, &0);
    assert!(!client.is_approved_for_all(&owner, &operator));
    assert!(client
        .try_transfer_from(&operator, &owner, &second_recipient, &11)
        .is_err());
    assert_eq!(client.owner_of(&11), owner);

    client.approve_for_all(&owner, &operator, &(current_ledger + 1));
    assert!(client.is_approved_for_all(&owner, &operator));
    fixture.env.ledger().set_sequence_number(current_ledger + 2);
    assert!(!client.is_approved_for_all(&owner, &operator));
    assert!(client
        .try_transfer_from(&operator, &owner, &second_recipient, &11)
        .is_err());
    assert_eq!(client.owner_of(&11), owner);
}

#[test]
fn failed_transfer_callback_rolls_back_ownership_and_balances() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let from = account(&fixture.env);
    let to = account(&fixture.env);
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).mint(
        &fixture.nft,
        &from,
        &12,
    );
    MockBorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .set_reject_transfers(&true);

    assert!(client.try_transfer(&from, &to, &12).is_err());
    assert_eq!(client.owner_of(&12), from);
    assert_eq!(client.balance(&from), 1);
    assert_eq!(client.balance(&to), 0);
}

#[test]
fn self_transfer_preserves_owner_and_balance_but_clears_token_approval() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    let owner = account(&fixture.env);
    let approved = account(&fixture.env);
    MockTroveManagerClient::new(&fixture.env, &fixture.trove_manager).mint(
        &fixture.nft,
        &owner,
        &13,
    );
    client.approve(
        &owner,
        &approved,
        &13,
        &(fixture.env.ledger().sequence() + 100),
    );

    client.transfer(&owner, &owner, &13);

    assert_eq!(client.owner_of(&13), owner);
    assert_eq!(client.balance(&owner), 1);
    assert_eq!(client.get_approved(&13), None);
}

#[test]
fn renderer_is_admin_only_and_builds_token_uri_from_live_trove_state() {
    let fixture = setup();
    let env = &fixture.env;
    let client = TroveNftClient::new(env, &fixture.nft);
    let owner = account(env);
    MockTroveManagerClient::new(env, &fixture.trove_manager).mint(&fixture.nft, &owner, &42);
    let renderer = deploy_renderer(env, Some(&fixture.nft));

    assert_eq!(client.renderer(), None);
    assert_eq!(
        client.token_uri(&42),
        String::from_str(env, "https://test.lucent.money/trove/42")
    );
    assert_eq!(
        client.try_set_renderer(&account(env), &renderer),
        Err(Ok(Error::NotAdmin))
    );
    // Not a contract, the NFT itself, a renderer for another branch's NFT,
    // and one whose BranchManager has no roles bound yet.
    let other_nft = deploy_nft(env, &fixture.admin);
    for invalid in [
        account(env),
        fixture.nft.clone(),
        deploy_renderer(env, Some(&other_nft)),
        deploy_renderer(env, None),
    ] {
        assert_eq!(
            client.try_set_renderer(&fixture.admin, &invalid),
            Err(Ok(Error::InvalidRenderer))
        );
    }

    client.set_renderer(&fixture.admin, &renderer);
    assert_eq!(
        env.auths(),
        [(
            fixture.admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    fixture.nft.clone(),
                    Symbol::new(env, "set_renderer"),
                    (&fixture.admin, &renderer).into_val(env),
                )),
                sub_invocations: [].into(),
            },
        )]
    );
    assert_eq!(
        env.events().all().filter_by_contract(&fixture.nft),
        [RendererUpdated {
            renderer: renderer.clone(),
        }
        .to_xdr(env, &fixture.nft)]
    );
    assert_eq!(client.renderer(), Some(renderer.clone()));
    assert_eq!(
        client.token_uri(&42),
        String::from_str(env, "data:application/json;base64,e30=")
    );
    assert_eq!(
        MockRendererClient::new(env, &renderer).request(),
        Some(RenderRequest {
            token_id: 42,
            owner,
            trove: latest_trove(42),
        })
    );
    // The collection metadata is unchanged.
    assert_eq!(
        client.base_uri(),
        String::from_str(env, "https://test.lucent.money/trove/")
    );
    assert_eq!(client.name(), String::from_str(env, "Lucent Test Trove"));
}

#[test]
fn token_uri_falls_back_to_base_uri_when_rendering_fails() {
    let fixture = setup();
    let env = &fixture.env;
    let client = TroveNftClient::new(env, &fixture.nft);
    MockTroveManagerClient::new(env, &fixture.trove_manager).mint(&fixture.nft, &account(env), &42);
    let renderer = deploy_renderer(env, Some(&fixture.nft));
    client.set_renderer(&fixture.admin, &renderer);
    let fallback = String::from_str(env, "https://test.lucent.money/trove/42");

    set_fails(env, &renderer, true);
    assert_eq!(client.token_uri(&42), fallback);

    set_fails(env, &renderer, false);
    set_fails(env, &fixture.trove_manager, true);
    assert_eq!(client.token_uri(&42), fallback);
    assert_eq!(MockRendererClient::new(env, &renderer).request(), None);

    set_fails(env, &fixture.trove_manager, false);
    assert_eq!(
        client.token_uri(&42),
        String::from_str(env, "data:application/json;base64,e30=")
    );
}

#[test]
fn token_uri_still_requires_an_existing_token_with_a_renderer() {
    let fixture = setup();
    let client = TroveNftClient::new(&fixture.env, &fixture.nft);
    client.set_renderer(
        &fixture.admin,
        &deploy_renderer(&fixture.env, Some(&fixture.nft)),
    );
    assert!(client.try_token_uri(&7).is_err());
}

/// A contract admin authorizes calls it makes directly, so this exercises the
/// real Soroban invoker-authorization path with no mocked signatures.
#[contract]
struct AdminProxy;

#[contractimpl]
impl AdminProxy {
    pub fn set_renderer(env: Env, nft: Address, admin: Address, renderer: Address) {
        TroveNftClient::new(&env, &nft).set_renderer(&admin, &renderer);
    }
}

#[test]
fn set_renderer_uses_real_contract_admin_authority() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = env.register(AdminProxy, ());
    let impostor = env.register(AdminProxy, ());
    let nft = deploy_nft(&env, &admin);
    let client = TroveNftClient::new(&env, &nft);
    let renderer = deploy_renderer(&env, Some(&nft));
    env.set_auths(&[]);

    // The admin address without its authorization.
    assert!(client.try_set_renderer(&admin, &renderer).is_err());
    // Another contract naming the admin cannot borrow its authority.
    assert!(AdminProxyClient::new(&env, &impostor)
        .try_set_renderer(&nft, &admin, &renderer)
        .is_err());
    // Another contract acting as itself is not the admin.
    assert!(AdminProxyClient::new(&env, &impostor)
        .try_set_renderer(&nft, &impostor, &renderer)
        .is_err());
    assert_eq!(client.renderer(), None);

    AdminProxyClient::new(&env, &admin).set_renderer(&nft, &admin, &renderer);
    assert!(env.auths().is_empty());
    assert_eq!(client.renderer(), Some(renderer));
}
