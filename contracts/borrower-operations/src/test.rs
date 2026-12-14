#![cfg(test)]

use super::*;
use active_pool::{ActivePool, ActivePoolClient, PoolRoles};
use branch_manager::{BranchManager, BranchManagerClient, Roles as BranchManagerRoles};
use coll_surplus_pool::{CollSurplusPool, CollSurplusPoolClient};
use collateral_registry::{Branch, CollateralRegistry, CollateralRegistryClient};
use default_pool::{DefaultPool, DefaultPoolClient};
use protocol_shared::{
    math::annual_interest_floor,
    stablecoin::STAR_USD_SCALE,
    troves::{
        Adjustment, BatchSwitchRequest, BatchUpdateRequest, BorrowerAdjustTroveRequest,
        BorrowerOpenTroveRequest, OrderingHint, RiskParameters, TroveChange, TroveStatus,
        RATE_SCALE,
    },
};
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractimpl, contracttype,
    testutils::{storage::Persistent as _, Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, MuxedAddress, Symbol,
};
use sorted_troves::{SortedTroves, SortedTrovesClient};
use stability_pool::{Roles as StabilityPoolRoles, StabilityPool, StabilityPoolClient};
use star_usd_controller::{StarUSDController, StarUSDControllerClient};
use trove_manager::{Roles as TroveManagerRoles, TroveManager, TroveManagerClient};
use trove_nft::{Roles as TroveNftRoles, TroveNft, TroveNftClient};
use xlm_usd_test_oracle::{XlmUsdTestOracle, XlmUsdTestOracleClient, PRICE_SCALE};

const UNIT: i128 = STAR_USD_SCALE;

#[contracttype]
#[derive(Clone)]
enum PersistentStorageKey {
    BatchManager(Address),
    Batch(Address),
    BatchMembers(Address),
    Trove(u32),
    Node(u32),
    Owner(u32),
    Balance(Address),
    Delegate(u32),
}

#[contract]
struct EmptyContract;

#[contractimpl]
impl EmptyContract {
    pub fn ping() -> bool {
        true
    }
}

/// A contract-owned trove exercises Soroban's real invoker authorization:
/// Proxy -> BorrowerOperations -> ActivePool -> collateral SAC.
#[contract]
struct BorrowerProxy;

#[contractimpl]
impl BorrowerProxy {
    pub fn open(
        env: Env,
        borrower_operations: Address,
        active_pool: Address,
        collateral: Address,
        request: BorrowerOpenTroveRequest,
    ) -> protocol_shared::troves::Trove {
        let owner = env.current_contract_address();
        let amount = request.collateral_amount;
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: active_pool.clone(),
                    fn_name: Symbol::new(&env, "deposit"),
                    args: vec![
                        &env,
                        borrower_operations.clone().into_val(&env),
                        owner.clone().into_val(&env),
                        amount.into_val(&env),
                    ],
                },
                sub_invocations: vec![
                    &env,
                    InvokerContractAuthEntry::Contract(SubContractInvocation {
                        context: ContractContext {
                            contract: collateral,
                            fn_name: Symbol::new(&env, "transfer"),
                            args: vec![
                                &env,
                                owner.into_val(&env),
                                MuxedAddress::from(active_pool).into_val(&env),
                                amount.into_val(&env),
                            ],
                        },
                        sub_invocations: vec![&env],
                    }),
                ],
            }),
        ]);
        BorrowerOperationsClient::new(&env, &borrower_operations).open_trove(&request)
    }

    pub fn simulate_price_feed_failure(env: Env, oracle: Address, branch_manager: Address) -> u64 {
        let admin = env.current_contract_address();
        XlmUsdTestOracleClient::new(&env, &oracle).simulate_failure(&admin, &branch_manager)
    }

    pub fn complete_bootstrap(env: Env, branch_manager: Address) {
        let admin = env.current_contract_address();
        BranchManagerClient::new(&env, &branch_manager).complete_bootstrap(&admin);
    }

    pub fn unpause_minting_debt(env: Env, branch_manager: Address) {
        let admin = env.current_contract_address();
        BranchManagerClient::new(&env, &branch_manager).unpause_minting_debt(&admin);
    }

    pub fn pause_registry_branch(env: Env, registry: Address, collateral: Address) {
        let guardian = env.current_contract_address();
        CollateralRegistryClient::new(&env, &registry).pause_branch_minting(&guardian, &collateral);
    }

    pub fn unpause_registry_branch(env: Env, registry: Address, collateral: Address) {
        let admin = env.current_contract_address();
        CollateralRegistryClient::new(&env, &registry).unpause_branch_minting(&admin, &collateral);
    }

    pub fn invoke_governance(
        env: Env,
        target: Address,
        function: Symbol,
        args: soroban_sdk::Vec<soroban_sdk::Val>,
    ) -> soroban_sdk::Val {
        env.invoke_contract(&target, &function, args)
    }

    pub fn propose_registry_admin(env: Env, registry: Address, new_admin: Address) {
        let admin = env.current_contract_address();
        CollateralRegistryClient::new(&env, &registry).propose_lucent_admin(&admin, &new_admin);
    }

    pub fn accept_registry_admin(env: Env, registry: Address) {
        let pending_admin = env.current_contract_address();
        CollateralRegistryClient::new(&env, &registry).accept_lucent_admin(&pending_admin);
    }
}

struct Fixture {
    env: Env,
    admin: Address,
    collateral: Address,
    star_usd: Address,
    price_feed: Address,
    active_pool: Address,
    default_pool: Address,
    stability_pool: Address,
    collateral_surplus_pool: Address,
    trove_manager: Address,
    trove_nft: Address,
    sorted_troves: Address,
    borrower_operations: Address,
    branch_manager: Address,
    registry: Address,
    sources: Option<(Address, Address)>,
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

fn setup_with_options(contract_admin: bool, public_minting: bool) -> Fixture {
    setup_with_price_feed(contract_admin, public_minting, false)
}

fn setup_with_price_feed(contract_admin: bool, public_minting: bool, dual: bool) -> Fixture {
    setup_with_price_feed_and_snapshots(contract_admin, public_minting, dual, !dual)
}

fn setup_with_price_feed_and_snapshots(
    contract_admin: bool,
    public_minting: bool,
    dual: bool,
    capture_snapshot_at_drop: bool,
) -> Fixture {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop,
    });
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let admin = if contract_admin {
        env.register(BorrowerProxy, ())
    } else {
        env.register_stellar_asset_contract_v2(Address::generate(&env))
            .issuer()
            .address()
    };
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let star_usd_asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let star_usd = star_usd_asset.address();

    let registry = env.register(
        CollateralRegistry,
        (&star_usd, &admin, &soroban_sdk::Vec::<Address>::new(&env)),
    );
    let controller = env.register(StarUSDController, (&admin, &star_usd));
    StellarAssetClient::new(&env, &star_usd).set_admin(&controller);
    StarUSDControllerClient::new(&env, &controller).set_collateral_registry(&admin, &registry);

    let (price_feed, sources) = if dual {
        dual_source_price_feed::register(&env, &registry, &collateral)
    } else {
        (
            env.register(
                XlmUsdTestOracle,
                (
                    &admin,
                    &collateral,
                    &(100 * PRICE_SCALE),
                    &(30 * 24 * 60 * 60_u64),
                ),
            ),
            None,
        )
    };
    // Setup spans multiple deployment transactions; each has its own budget.
    env.cost_estimate().budget().reset_default();
    let active_pool = env.register(ActivePool, (&registry, &collateral));
    let default_pool = env.register(DefaultPool, (&registry, &collateral));
    let collateral_surplus_pool = env.register(CollSurplusPool, (&registry, &collateral));
    let stability_pool = env.register(StabilityPool, (&registry, &collateral, &star_usd));
    let trove_manager = env.register(TroveManager, (&registry, &collateral));
    let sorted_troves = env.register(SortedTroves, (&registry,));
    let borrower_operations = env.register(BorrowerOperations, (&registry, &collateral, &star_usd));
    let trove_nft = env.register(
        TroveNft,
        (
            &registry,
            &soroban_sdk::String::from_str(&env, "https://test.lucent.money/trove/"),
            &soroban_sdk::String::from_str(&env, "Lucent XLM Trove"),
            &soroban_sdk::String::from_str(&env, "LUCENTXLM"),
        ),
    );
    let branch_manager = env.register(
        BranchManager,
        (&registry, &collateral, &risk_parameters(), &!public_minting),
    );
    let interest_router = env.register(EmptyContract, ());
    let factory = env.register(
        branch_registration_coordinator::BranchRegistrationCoordinator,
        (&registry,),
    );

    env.cost_estimate().budget().reset_default();
    ActivePoolClient::new(&env, &active_pool).bind_roles(
        &admin,
        &PoolRoles {
            borrower_operations: borrower_operations.clone(),
            trove_manager: trove_manager.clone(),
            stability_pool: stability_pool.clone(),
            default_pool: default_pool.clone(),
            branch_manager: branch_manager.clone(),
            star_usd_controller: controller.clone(),
            interest_router: interest_router.clone(),
        },
        &risk_parameters().stability_pool_yield_split,
    );
    DefaultPoolClient::new(&env, &default_pool).bind_roles(&admin, &active_pool, &trove_manager);
    CollSurplusPoolClient::new(&env, &collateral_surplus_pool).bind_roles(
        &admin,
        &trove_manager,
        &borrower_operations,
        &branch_manager,
    );
    StabilityPoolClient::new(&env, &stability_pool).bind_roles(
        &admin,
        &StabilityPoolRoles {
            active_pool: active_pool.clone(),
            trove_manager: trove_manager.clone(),
            star_usd_controller: controller.clone(),
            branch_manager: branch_manager.clone(),
        },
    );
    SortedTrovesClient::new(&env, &sorted_troves).bind_trove_manager(&admin, &trove_manager);
    TroveManagerClient::new(&env, &trove_manager).bind_roles(
        &admin,
        &TroveManagerRoles {
            borrower_operations: borrower_operations.clone(),
            trove_nft: trove_nft.clone(),
            active_pool: active_pool.clone(),
            default_pool: default_pool.clone(),
            branch_manager: branch_manager.clone(),
            sorted_troves: sorted_troves.clone(),
        },
    );
    TroveNftClient::new(&env, &trove_nft).bind_roles(
        &admin,
        &TroveNftRoles {
            trove_manager: trove_manager.clone(),
            borrower_operations: borrower_operations.clone(),
        },
    );
    env.cost_estimate().budget().reset_default();
    BranchManagerClient::new(&env, &branch_manager).bind_roles(
        &admin,
        &BranchManagerRoles {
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
        },
    );
    BorrowerOperationsClient::new(&env, &borrower_operations).bind_components(
        &admin,
        &Roles {
            trove_manager: trove_manager.clone(),
            trove_nft: trove_nft.clone(),
            active_pool: active_pool.clone(),
            default_pool: default_pool.clone(),
            collateral_surplus_pool: collateral_surplus_pool.clone(),
            price_feed: price_feed.clone(),
            branch_manager: branch_manager.clone(),
            star_usd_controller: controller.clone(),
        },
    );
    if dual {
        xlm_usd_price_feed::XlmUsdPriceFeedClient::new(&env, &price_feed)
            .bind_branch(&admin, &branch_manager);
    }
    env.cost_estimate().budget().reset_default();
    let registry_client = CollateralRegistryClient::new(&env, &registry);
    registry_client.set_branch_factory(&admin, &factory);
    let branch = Branch {
        token: collateral.clone(),
        trove_manager: trove_manager.clone(),
        trove_nft: trove_nft.clone(),
        stability_pool: stability_pool.clone(),
        borrower_operations: borrower_operations.clone(),
        active_pool: active_pool.clone(),
        branch_manager: branch_manager.clone(),
    };
    registry_client.propose_new_branch(&factory, &branch);
    let executable_at = registry_client.pending_branch(&collateral).executable_at;
    env.ledger().set_timestamp(executable_at);
    if let Some((primary, secondary)) = &sources {
        dual_source_price_feed::FeedClient::new(&env, primary)
            .set(&(100 * PRICE_SCALE), &executable_at);
        dual_source_price_feed::FeedClient::new(&env, secondary)
            .set(&(101 * PRICE_SCALE), &executable_at);
    }
    registry_client.execute_new_branch(&factory, &collateral);

    // Contract deployment and one-time component binding are not part of any
    // borrower transaction under test. Start each fixture's operational phase
    // with a fresh budget so authorization-tree observation cannot consume the
    // remainder left by setup.
    env.cost_estimate().budget().reset_unlimited();

    Fixture {
        env,
        admin,
        collateral,
        star_usd,
        price_feed,
        active_pool,
        default_pool,
        stability_pool,
        collateral_surplus_pool,
        trove_manager,
        trove_nft,
        sorted_troves,
        borrower_operations,
        branch_manager,
        registry,
        sources,
    }
}

fn setup() -> Fixture {
    setup_with_options(false, true)
}

fn mint_collateral(fixture: &Fixture, owner: &Address, amount: i128) {
    fixture.env.mock_all_auths();
    StellarAssetClient::new(&fixture.env, &fixture.collateral).mint(owner, &amount);
}

fn open_request(
    owner: &Address,
    collateral: i128,
    debt: i128,
    rate: i128,
    hint: OrderingHint,
) -> BorrowerOpenTroveRequest {
    BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount: collateral,
        borrowed_amount: debt,
        annual_interest_rate: rate,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: None,
        ordering_hint: hint,
    }
}

mod api_differences;
mod auth;
mod dual_source_price_feed;
mod governance;
mod interest_rates;
mod invariants;
mod lifecycle;
mod liquidation_parity;
mod rate_timing;
mod stability_pool_yield;

#[test]
fn new_branch_starts_with_minting_debt_paused() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .issuer()
        .address();
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let registry = protocol_shared::testutils::admin_registry(&env, &admin);
    let branch_manager = env.register(
        BranchManager,
        (&registry, &collateral, &risk_parameters(), &true),
    );
    let branch = BranchManagerClient::new(&env, &branch_manager);

    assert!(!branch.minting_debt_allowed());
    assert!(branch.bootstrapping());
    assert_eq!(branch.version(), 1);
}

#[test]
fn emergency_paused_branch_blocks_all_openings_but_allows_safe_adjustments() {
    let fixture = setup();
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let user = Address::generate(&fixture.env);
    mint_collateral(&fixture, &user, 45 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let existing = bo.open_trove(&open_request(
        &user,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    branch.pause_minting_debt(&fixture.admin);
    assert!(!branch.minting_debt_allowed());

    assert_eq!(
        bo.try_open_trove(&open_request(
            &user,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        )),
        Err(Ok(Error::MintingDebtPaused))
    );
    assert_eq!(
        bo.try_adjust_trove(&BorrowerAdjustTroveRequest {
            caller: user.clone(),
            trove_id: existing.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: 0,
                debt_increase: UNIT,
                debt_repayment: 0,
            },
            new_annual_rate: None,
            maximum_upfront_fee: UNIT,
            ordering_hint: empty_hint(),
        }),
        Err(Ok(Error::MintingDebtPaused))
    );
    let safer = bo.adjust_trove(&BorrowerAdjustTroveRequest {
        caller: user.clone(),
        trove_id: existing.id,
        adjustment: Adjustment {
            collateral_deposit: UNIT,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    });
    assert_eq!(safer.collateral, existing.collateral + UNIT);

    // A completed branch has no admin bypass while emergency-paused.
    fixture.env.as_contract(&fixture.borrower_operations, || {
        assert_eq!(
            validation::require_opening(&fixture.env, &fixture.admin),
            Err(Error::MintingDebtPaused)
        );
        assert_eq!(
            validation::require_opening(&fixture.env, &user),
            Err(Error::MintingDebtPaused)
        );
    });

    branch.unpause_minting_debt(&fixture.admin);
    assert!(branch.minting_debt_allowed());
}

#[test]
fn luc_01_pause_preserves_accrued_repayment_and_owner_close() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let donor = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    mint_collateral(&fixture, &donor, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.open_trove(&open_request(
        &donor,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(trove.id),
            next_id: None,
        },
    ));

    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 7 * 24 * 60 * 60);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    branch.pause_minting_debt(&fixture.admin);
    assert!(!branch.minting_debt_allowed());

    // LUC-01 was caused by branch disable revoking ActivePool's mint role.
    // The Ebisu-aligned pause is only a debt-entry policy state, so both
    // production minters remain registered while pending interest accrues.
    let controller_address = StellarAssetClient::new(&fixture.env, &fixture.star_usd).admin();
    let controller = StarUSDControllerClient::new(&fixture.env, &controller_address);
    assert!(controller.is_authorized_minter(&fixture.active_pool));
    assert!(controller.is_authorized_minter(&fixture.borrower_operations));
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    assert!(active.pending_interest() > 0);
    let debt_before_repayment = TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .latest_trove(&trove.id)
        .entire_debt;

    fixture.env.cost_estimate().budget().reset_unlimited();
    let repaid = bo.adjust_trove(&BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: UNIT,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    });
    assert!(repaid.debt < debt_before_repayment);
    assert_eq!(active.pending_interest(), 0);

    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 7 * 24 * 60 * 60);
    assert!(active.pending_interest() > 0);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let maximum_debt = manager.latest_trove(&trove.id).entire_debt + 50 * UNIT;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let shortfall = maximum_debt - star_usd.balance(&owner);
    assert!(shortfall > 0);
    star_usd.transfer(&donor, MuxedAddress::from(owner.clone()), &shortfall);

    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.close_trove(&owner, &trove.id, &maximum_debt);
    assert_eq!(manager.trove(&trove.id).status, TroveStatus::ClosedByOwner);
    assert!(TroveNftClient::new(&fixture.env, &fixture.trove_nft)
        .try_owner_of(&trove.id)
        .is_err());
    assert!(!branch.minting_debt_allowed());
}

#[test]
fn pause_guardian_can_pause_but_only_admin_can_unpause() {
    let fixture = setup();
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let guardian = fixture.env.register(EmptyContract, ());
    let stranger = Address::generate(&fixture.env);

    branch.set_pause_guardian(&fixture.admin, &guardian);
    assert_eq!(branch.pause_guardian(), guardian);
    assert_eq!(
        branch.try_pause_minting_debt(&stranger),
        Err(Ok(branch_manager::Error::UnauthorizedPause))
    );
    assert!(branch.minting_debt_allowed());

    branch.pause_minting_debt(&guardian);
    assert!(!branch.minting_debt_allowed());
    assert_eq!(
        branch.try_unpause_minting_debt(&guardian),
        Err(Ok(branch_manager::Error::NotAdmin))
    );
    branch.unpause_minting_debt(&fixture.admin);
    assert!(branch.minting_debt_allowed());
}

#[test]
fn registry_pause_and_admin_handover_unpause_use_direct_contract_authority() {
    let fixture = setup_with_options(true, true);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let new_admin = fixture.env.register(BorrowerProxy, ());
    assert!(branch.minting_debt_allowed());

    fixture.env.set_auths(&[]);
    fixture.env.cost_estimate().budget().reset_unlimited();
    BorrowerProxyClient::new(&fixture.env, &fixture.admin)
        .pause_registry_branch(&fixture.registry, &fixture.collateral);

    assert!(!branch.minting_debt_allowed());
    assert!(fixture.env.auths().is_empty());

    BorrowerProxyClient::new(&fixture.env, &fixture.admin)
        .propose_registry_admin(&fixture.registry, &new_admin);
    BorrowerProxyClient::new(&fixture.env, &new_admin).accept_registry_admin(&fixture.registry);
    assert_eq!(
        CollateralRegistryClient::new(&fixture.env, &fixture.registry).lucent_admin(),
        new_admin
    );

    BorrowerProxyClient::new(&fixture.env, &new_admin)
        .unpause_registry_branch(&fixture.registry, &fixture.collateral);
    assert!(branch.minting_debt_allowed());
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn bootstrap_cannot_complete_before_the_first_trove_exists() {
    let fixture = setup_with_options(false, false);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);

    assert!(branch.bootstrapping());
    assert_eq!(
        branch.try_complete_bootstrap(&fixture.admin),
        Err(Ok(branch_manager::Error::BootstrapTroveMissing))
    );
}

#[test]
fn paused_contract_admin_opens_bootstrap_trove_with_real_nested_authorization() {
    let fixture = setup_with_options(true, false);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    assert!(!branch.minting_debt_allowed());
    mint_collateral(&fixture, &fixture.admin, 20 * UNIT);
    fixture.env.set_auths(&[]);
    fixture.env.cost_estimate().budget().reset_unlimited();

    let trove = BorrowerProxyClient::new(&fixture.env, &fixture.admin).open(
        &fixture.borrower_operations,
        &fixture.active_pool,
        &fixture.collateral,
        &open_request(
            &fixture.admin,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ),
    );

    assert_eq!(trove.id, 1);
    assert_eq!(
        TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&trove.id),
        fixture.admin
    );
    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .extend_trove_ttl(&trove.id);
    assert!(!branch.minting_debt_allowed());
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&fixture.admin),
        1_000 * UNIT
    );
    assert!(branch.bootstrapping());
    fixture.env.as_contract(&fixture.borrower_operations, || {
        assert_eq!(
            validation::require_opening(&fixture.env, &fixture.admin),
            Err(Error::MintingDebtPaused)
        );
    });
    BorrowerProxyClient::new(&fixture.env, &fixture.admin)
        .complete_bootstrap(&fixture.branch_manager);
    assert!(!branch.bootstrapping());
    assert!(!branch.minting_debt_allowed());
    BorrowerProxyClient::new(&fixture.env, &fixture.admin)
        .unpause_minting_debt(&fixture.branch_manager);
    assert!(branch.minting_debt_allowed());
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn live_branch_cannot_close_or_liquidate_its_only_trove() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let debt = manager.latest_trove(&trove.id).entire_debt;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    StellarAssetClient::new(&fixture.env, &fixture.star_usd)
        .mint(&owner, &(debt - star_usd.balance(&owner)));
    let owner_star_before = star_usd.balance(&owner);
    let borrower_operations_star_before = star_usd.balance(&fixture.borrower_operations);

    assert!(bo.try_close_trove(&owner, &trove.id, &debt).is_err());
    assert_eq!(star_usd.balance(&owner), owner_star_before);
    assert_eq!(
        star_usd.balance(&fixture.borrower_operations),
        borrower_operations_star_before
    );
    assert_eq!(manager.active_count(), 1);
    assert_eq!(manager.trove(&trove.id).status, TroveStatus::Active);

    fixture.env.as_contract(&fixture.branch_manager, || {
        assert_eq!(
            manager.try_close_trove_for_liquidation(&fixture.branch_manager, &trove.id),
            Err(Ok(trove_manager::Error::OnlyOneTroveLeft))
        );
    });
    assert_eq!(manager.active_count(), 1);
    assert_eq!(manager.trove(&trove.id).status, TroveStatus::Active);
}

#[test]
fn owner_can_close_the_final_trove_after_shutdown() {
    let fixture = setup();
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let mut parameters = branch.risk_parameters();
    parameters.minimum_annual_interest_rate = 0;
    branch.propose_risk_parameters(&fixture.admin, &parameters);
    let executable_at = branch.pending_risk_parameters().unwrap().executable_at;
    fixture.env.ledger().set_timestamp(executable_at);
    branch.execute_risk_parameters();

    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        20 * UNIT,
        1_000 * UNIT,
        0,
        empty_hint(),
    ));
    assert_eq!(trove.debt, 1_000 * UNIT);

    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(49 * PRICE_SCALE));
    assert!(branch.shutdown() > 0);

    // Final unwind must remain available even if the source cannot be read.
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + oracle.max_age() + 1);
    assert_eq!(
        oracle.try_price(),
        Err(Ok(xlm_usd_test_oracle::Error::StalePrice))
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let closed = bo.close_trove(&owner, &trove.id, &trove.debt);
    assert_eq!(closed.debt, 1_000 * UNIT);
    assert_eq!(closed.collateral, 20 * UNIT);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager).active_count(),
        0
    );
    assert!(TroveNftClient::new(&fixture.env, &fixture.trove_nft)
        .try_owner_of(&trove.id)
        .is_err());
}

#[test]
fn open_and_adjust_conserve_tokens_and_debt() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let request = open_request(
        &owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    );

    fixture.env.set_auths(&[]);
    assert!(bo.try_open_trove(&request).is_err());
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager).active_count(),
        0
    );

    fixture.env.mock_all_auths();
    let trove = bo.open_trove(&request);
    assert_eq!(trove.id, 1);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&owner),
        5 * UNIT
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&owner),
        1_000 * UNIT
    );
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).accounted_collateral(),
        20 * UNIT
    );

    fixture.env.cost_estimate().budget().reset_unlimited();
    let adjusted = bo.adjust_trove(&BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 2 * UNIT,
            collateral_withdrawal: 0,
            debt_increase: 100 * UNIT,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    });
    assert_eq!(adjusted.collateral, 22 * UNIT);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&owner),
        1_100 * UNIT
    );
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).accounted_collateral(),
        22 * UNIT
    );
    assert!(ActivePoolClient::new(&fixture.env, &fixture.active_pool).debt() >= adjusted.debt);
}

#[test]
fn recovery_mode_allows_value_matched_deleveraging_but_not_collateral_leakage() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(70 * PRICE_SCALE));
    assert!(
        BranchManagerClient::new(&fixture.env, &fixture.branch_manager).total_collateral_ratio()
            < risk_parameters().critical_collateral_ratio
    );

    fixture.env.cost_estimate().budget().reset_unlimited();
    assert!(bo
        .try_adjust_trove(&BorrowerAdjustTroveRequest {
            caller: owner.clone(),
            trove_id: trove.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: 0,
                debt_increase: 0,
                debt_repayment: 0,
            },
            new_annual_rate: Some(RATE_SCALE * 6 / 100),
            maximum_upfront_fee: 100 * UNIT,
            ordering_hint: empty_hint(),
        })
        .is_err());

    let request = |debt_repayment| BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: UNIT,
            debt_increase: 0,
            debt_repayment,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    };
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert!(bo.try_adjust_trove(&request(70 * UNIT - 1)).is_err());

    fixture.env.cost_estimate().budget().reset_unlimited();
    let adjusted = bo.adjust_trove(&request(70 * UNIT));
    assert_eq!(adjusted.collateral, 19 * UNIT);
    assert!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .latest_trove(&trove.id)
            .entire_debt
            < 1_000 * UNIT
    );
}

#[test]
fn time_accrues_individual_and_aggregate_interest() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    let trove = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .open_trove(&open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ));
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    let latest =
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager).latest_trove(&trove.id);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    assert!(latest.accrued_interest > 0);
    assert!(active.pending_interest() >= latest.accrued_interest);
    assert!(active.debt() >= latest.entire_debt);
}

#[test]
fn liquidation_offsets_then_redistributes_without_losing_collateral() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let risky_owner = Address::generate(&fixture.env);
    let liquidator = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 30 * UNIT);
    mint_collateral(&fixture, &risky_owner, 12 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = bo.open_trove(&open_request(
        &safe_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 25,
        empty_hint(),
    ));
    // Mocked authorization trees accumulate in the host. Each client call is
    // a separate transaction, so reset the test budget between transactions.
    fixture.env.cost_estimate().budget().reset_unlimited();
    let risky = bo.open_trove(&open_request(
        &risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    fixture.env.mock_all_auths_allowing_non_root_auth();
    fixture.env.cost_estimate().budget().reset_unlimited();
    StabilityPoolClient::new(&fixture.env, &fixture.stability_pool).provide(
        &safe_owner,
        &(900 * UNIT),
        &true,
    );
    fixture.env.mock_all_auths();
    fixture.env.cost_estimate().budget().reset_unlimited();
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(80 * PRICE_SCALE));

    fixture.env.cost_estimate().budget().reset_unlimited();
    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(&liquidator, &soroban_sdk::vec![&fixture.env, risky.id]);
    assert_eq!(totals.troves_liquidated, 1);
    assert!(totals.debt_offset > 0);
    assert!(totals.debt_redistributed > 0);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&risky.id)
            .status,
        TroveStatus::ClosedByLiquidation
    );
    assert!(TroveNftClient::new(&fixture.env, &fixture.trove_nft)
        .try_owner_of(&risky.id)
        .is_err());
    assert!(DefaultPoolClient::new(&fixture.env, &fixture.default_pool).debt() > 0);
    assert!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .latest_trove(&safe.id)
            .redistributed_debt_gain
            > 0
    );
    assert!(
        StabilityPoolClient::new(&fixture.env, &fixture.stability_pool)
            .depositor(&safe_owner)
            .collateral_gain
            > 0
    );
}

#[test]
fn liquidation_batch_does_not_recheck_later_troves_after_current_batch_rewards() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let unsafe_owner = Address::generate(&fixture.env);
    let near_mcr_owner = Address::generate(&fixture.env);
    let liquidator = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 30 * UNIT);
    mint_collateral(&fixture, &unsafe_owner, 12 * UNIT);
    mint_collateral(&fixture, &near_mcr_owner, 14 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = bo.open_trove(&open_request(
        &safe_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let unsafe_trove = bo.open_trove(&open_request(
        &unsafe_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 5 / 100,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let near_mcr = bo.open_trove(&open_request(
        &near_mcr_owner,
        14 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(unsafe_trove.id),
            next_id: None,
        },
    ));
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(80 * PRICE_SCALE));

    fixture.env.cost_estimate().budget().reset_unlimited();
    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &liquidator,
            &soroban_sdk::vec![&fixture.env, unsafe_trove.id, near_mcr.id],
        );

    assert_eq!(totals.troves_liquidated, 1);
    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    assert_eq!(
        trove_manager.trove(&unsafe_trove.id).status,
        TroveStatus::ClosedByLiquidation
    );
    assert_eq!(
        trove_manager.trove(&near_mcr.id).status,
        TroveStatus::Active
    );
    assert!(
        trove_manager
            .latest_trove(&near_mcr.id)
            .redistributed_debt_gain
            > 0
    );
}

#[test]
fn stake_snapshot_includes_default_pool_across_two_redistributions() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let first_risky_owner = Address::generate(&fixture.env);
    let second_risky_owner = Address::generate(&fixture.env);
    let newcomer_owner = Address::generate(&fixture.env);
    let liquidator = Address::generate(&fixture.env);
    for (owner, amount) in [
        (&safe_owner, 30 * UNIT),
        (&first_risky_owner, 12 * UNIT),
        (&second_risky_owner, 12 * UNIT),
        (&newcomer_owner, 30 * UNIT),
    ] {
        mint_collateral(&fixture, owner, amount);
    }
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = bo.open_trove(&open_request(
        &safe_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let first_risky = bo.open_trove(&open_request(
        &first_risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 5 / 100,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let second_risky = bo.open_trove(&open_request(
        &second_risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(first_risky.id),
            next_id: None,
        },
    ));
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&fixture.admin, &(80 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    BranchManagerClient::new(&fixture.env, &fixture.branch_manager).batch_liquidate_troves(
        &liquidator,
        &soroban_sdk::vec![&fixture.env, first_risky.id],
    );

    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let snapshot_stakes = trove_manager.total_stakes();
    let backing_collateral = ActivePoolClient::new(&fixture.env, &fixture.active_pool)
        .accounted_collateral()
        + DefaultPoolClient::new(&fixture.env, &fixture.default_pool).accounted_collateral();
    assert!(DefaultPoolClient::new(&fixture.env, &fixture.default_pool).accounted_collateral() > 0);
    oracle.set_price(&fixture.admin, &(100 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let newcomer = bo.open_trove(&open_request(
        &newcomer_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 7 / 100,
        OrderingHint {
            previous_id: Some(second_risky.id),
            next_id: None,
        },
    ));
    assert_eq!(
        newcomer.stake,
        (30 * UNIT * snapshot_stakes) / backing_collateral
    );
    assert!(newcomer.stake < newcomer.collateral);

    oracle.set_price(&fixture.admin, &(80 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let second_totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &liquidator,
            &soroban_sdk::vec![&fixture.env, second_risky.id],
        );
    assert_eq!(second_totals.troves_liquidated, 1);
    let newcomer_latest = trove_manager.latest_trove(&newcomer.id);
    assert!(newcomer_latest.redistributed_collateral_gain > 0);
    assert!(newcomer_latest.redistributed_debt_gain > 0);
}

#[test]
fn stability_pool_two_depositors_share_losses_and_collateral_proportionally() {
    let fixture = setup();
    let first = Address::generate(&fixture.env);
    let second = Address::generate(&fixture.env);
    let risky_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &first, 30 * UNIT);
    mint_collateral(&fixture, &second, 30 * UNIT);
    mint_collateral(&fixture, &risky_owner, 12 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let first_trove = bo.open_trove(&open_request(
        &first,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 25,
        empty_hint(),
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let second_trove = bo.open_trove(&open_request(
        &second,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        OrderingHint {
            previous_id: Some(first_trove.id),
            next_id: None,
        },
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let risky = bo.open_trove(&open_request(
        &risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(second_trove.id),
            next_id: None,
        },
    ));
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    fixture.env.cost_estimate().budget().reset_unlimited();
    pool.provide(&first, &(500 * UNIT), &true);
    fixture.env.cost_estimate().budget().reset_unlimited();
    pool.provide(&second, &(1_000 * UNIT), &true);
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed).set_price(
        &XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed).admin(),
        &(80 * PRICE_SCALE),
    );

    fixture.env.cost_estimate().budget().reset_unlimited();
    BranchManagerClient::new(&fixture.env, &fixture.branch_manager).batch_liquidate_troves(
        &Address::generate(&fixture.env),
        &soroban_sdk::vec![&fixture.env, risky.id],
    );
    let first_state = pool.depositor(&first);
    let second_state = pool.depositor(&second);
    assert!(first_state.compounded_deposit > 0);
    assert!(first_state.collateral_gain > 0);
    // The second depositor supplied exactly twice as much. Integer rounding
    // can differ by one base unit at each distribution boundary.
    assert!((second_state.compounded_deposit - 2 * first_state.compounded_deposit).abs() <= 2);
    assert!((second_state.collateral_gain - 2 * first_state.collateral_gain).abs() <= 2);
    let accounted_deposits = first_state
        .compounded_deposit
        .checked_add(second_state.compounded_deposit)
        .unwrap();
    assert!(accounted_deposits <= pool.total_deposits());
    assert!(pool.total_deposits() - accounted_deposits <= 2);

    fixture.env.cost_estimate().budget().reset_unlimited();
    pool.withdraw(&first, &i128::MAX, &true);
    fixture.env.cost_estimate().budget().reset_unlimited();
    pool.withdraw(&second, &i128::MAX, &true);
    assert!(pool.total_deposits() <= 2);
    assert!(pool.collateral_balance() <= 2);
}

#[test]
fn stability_pool_multi_round_sequence_conserves_sac_balances_and_gains() {
    let fixture = setup();
    let first = Address::generate(&fixture.env);
    let second = Address::generate(&fixture.env);
    let third = Address::generate(&fixture.env);
    let first_risky_owner = Address::generate(&fixture.env);
    let second_risky_owner = Address::generate(&fixture.env);
    for owner in [&first, &second, &third] {
        mint_collateral(&fixture, owner, 30 * UNIT);
    }
    mint_collateral(&fixture, &first_risky_owner, 12 * UNIT);
    mint_collateral(&fixture, &second_risky_owner, 12 * UNIT);

    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let mut previous = None;
    for (owner, rate) in [
        (&first, RATE_SCALE * 4 / 100),
        (&second, RATE_SCALE * 5 / 100),
        (&third, RATE_SCALE * 6 / 100),
    ] {
        fixture.env.cost_estimate().budget().reset_unlimited();
        let trove = bo.open_trove(&open_request(
            owner,
            30 * UNIT,
            1_000 * UNIT,
            rate,
            OrderingHint {
                previous_id: previous,
                next_id: None,
            },
        ));
        previous = Some(trove.id);
    }
    fixture.env.cost_estimate().budget().reset_unlimited();
    let first_risky = bo.open_trove(&open_request(
        &first_risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 7 / 100,
        OrderingHint {
            previous_id: previous,
            next_id: None,
        },
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let second_risky = bo.open_trove(&open_request(
        &second_risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 8 / 100,
        OrderingHint {
            previous_id: Some(first_risky.id),
            next_id: None,
        },
    ));

    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    for (depositor, amount) in [
        (&first, 500 * UNIT),
        (&second, 700 * UNIT),
        (&third, 800 * UNIT),
    ] {
        fixture.env.cost_estimate().budget().reset_unlimited();
        pool.provide(depositor, &amount, &true);
    }
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let collateral = TokenClient::new(&fixture.env, &fixture.collateral);
    assert_eq!(
        star_usd.balance(&fixture.stability_pool),
        pool.total_deposits() + pool.yield_owed() + pool.yield_pending()
    );

    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(80 * PRICE_SCALE));
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    fixture.env.cost_estimate().budget().reset_unlimited();
    branch.batch_liquidate_troves(
        &Address::generate(&fixture.env),
        &soroban_sdk::vec![&fixture.env, first_risky.id],
    );
    assert_eq!(
        star_usd.balance(&fixture.stability_pool),
        pool.total_deposits() + pool.yield_owed() + pool.yield_pending()
    );
    assert_eq!(
        collateral.balance(&fixture.stability_pool),
        pool.collateral_balance()
    );

    fixture.env.cost_estimate().budget().reset_unlimited();
    pool.provide(&first, &(400 * UNIT), &false);
    fixture.env.cost_estimate().budget().reset_unlimited();
    branch.batch_liquidate_troves(
        &Address::generate(&fixture.env),
        &soroban_sdk::vec![&fixture.env, second_risky.id],
    );

    let states = [
        pool.depositor(&first),
        pool.depositor(&second),
        pool.depositor(&third),
    ];
    let depositor_total = states
        .iter()
        .map(|state| state.compounded_deposit)
        .sum::<i128>();
    let depositor_collateral = states
        .iter()
        .map(|state| state.collateral_gain + state.stashed_collateral)
        .sum::<i128>();
    assert!(depositor_total <= pool.total_deposits());
    assert!(pool.total_deposits() - depositor_total <= 6);
    assert!(depositor_collateral <= pool.collateral_balance());
    assert!(pool.collateral_balance() - depositor_collateral <= 6);
    assert_eq!(
        star_usd.balance(&fixture.stability_pool),
        pool.total_deposits() + pool.yield_owed() + pool.yield_pending()
    );
    assert_eq!(
        collateral.balance(&fixture.stability_pool),
        pool.collateral_balance()
    );

    let collateral_before_claims = pool.collateral_balance();
    let mut collateral_claimed = 0_i128;
    for depositor in [&first, &second, &third] {
        fixture.env.cost_estimate().budget().reset_unlimited();
        let withdrawn = pool.withdraw(depositor, &i128::MAX, &false);
        assert!(withdrawn > 0);
        let stashed = pool.depositor(depositor).stashed_collateral;
        assert!(stashed > 0);
        fixture.env.cost_estimate().budget().reset_unlimited();
        collateral_claimed += pool.claim_collateral(depositor);
    }
    assert_eq!(
        collateral_claimed + pool.collateral_balance(),
        collateral_before_claims
    );
    assert!(pool.total_deposits() <= 6);
    assert!(pool.collateral_balance() <= 6);
    assert_eq!(
        star_usd.balance(&fixture.stability_pool),
        pool.total_deposits() + pool.yield_owed() + pool.yield_pending()
    );
    assert_eq!(
        collateral.balance(&fixture.stability_pool),
        pool.collateral_balance()
    );
}

#[test]
fn registry_redemption_burns_debt_and_returns_collateral() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let other_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    mint_collateral(&fixture, &other_owner, 25 * UNIT);
    let first = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .open_trove(&open_request(
            &owner,
            25 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ));
    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations).open_trove(
        &open_request(
            &other_owner,
            25 * UNIT,
            1_000 * UNIT,
            RATE_SCALE * 6 / 100,
            OrderingHint {
                previous_id: Some(first.id),
                next_id: None,
            },
        ),
    );
    StellarAssetClient::new(&fixture.env, &fixture.star_usd).mint(&owner, &(300 * UNIT));
    let before_star = TokenClient::new(&fixture.env, &fixture.star_usd).balance(&owner);
    let before_collateral = TokenClient::new(&fixture.env, &fixture.collateral).balance(&owner);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let redemption_state = branch.redemption_state();
    assert_eq!(redemption_state.total_debt, branch.total_debt());
    assert_eq!(redemption_state.unbacked_debt, branch.unbacked_debt());
    assert_eq!(redemption_state.price, branch.redemption_price());
    assert_eq!(
        redemption_state.redemption_fee_floor,
        branch.risk_parameters().redemption_fee_floor
    );
    assert!(redemption_state.redeemable);
    let debt_before_failure = manager.latest_trove(&first.id).entire_debt;
    let failed_amount = 100 * UNIT;
    fixture.env.set_auths(&[]);
    let failed_transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            &owner,
            MuxedAddress::from(fixture.registry.clone()),
            failed_amount,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let failed_sub_invokes = [failed_transfer];
    let failed_redeem = MockAuthInvoke {
        contract: &fixture.registry,
        fn_name: "redeem_collateral",
        args: (&owner, failed_amount, 0_i128, 1_u32).into_val(&fixture.env),
        sub_invokes: &failed_sub_invokes,
    };
    let failed_auths = [MockAuth {
        address: &owner,
        invoke: &failed_redeem,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert!(
        CollateralRegistryClient::new(&fixture.env, &fixture.registry)
            .mock_auths(&failed_auths)
            .try_redeem_collateral(&owner, &failed_amount, &0_i128, &1_u32)
            .is_err()
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&owner),
        before_star
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&fixture.registry),
        0
    );
    assert_eq!(
        manager.latest_trove(&first.id).entire_debt,
        debt_before_failure
    );

    let amount = 1_200 * UNIT;
    fixture.env.set_auths(&[]);
    let token_transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (&owner, MuxedAddress::from(fixture.registry.clone()), amount).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let sub_invokes = [token_transfer];
    let redeem_invoke = MockAuthInvoke {
        contract: &fixture.registry,
        fn_name: "redeem_collateral",
        args: (&owner, amount, RATE_SCALE, 1_u32).into_val(&fixture.env),
        sub_invokes: &sub_invokes,
    };
    let auths = [MockAuth {
        address: &owner,
        invoke: &redeem_invoke,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    let result = CollateralRegistryClient::new(&fixture.env, &fixture.registry)
        .mock_auths(&auths)
        .redeem_collateral(&owner, &amount, &RATE_SCALE, &1_u32);
    assert!(result.redeemed_debt > 0);
    assert!(result.redeemed_debt < amount);
    assert!(result.collateral_sent > 0);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&owner),
        before_star - result.redeemed_debt
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&owner),
        before_collateral + result.collateral_sent
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&fixture.registry),
        0
    );
}

#[test]
fn batch_interest_and_management_fee_accrue_from_one_aggregate() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60_u64,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount: 25 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager.clone()),
        ordering_hint: empty_hint(),
    });
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    let latest =
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager).latest_trove(&trove.id);
    assert!(latest.accrued_interest > 0);
    assert!(latest.accrued_batch_management_fee > 0);
    assert!(ActivePoolClient::new(&fixture.env, &fixture.active_pool).pending_batch_fee() > 0);
}

#[test]
fn aggregate_trove_keeper_extends_every_batch_dependency() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    let individual_owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    mint_collateral(&fixture, &individual_owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60_u64,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount: 25 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager.clone()),
        ordering_hint: empty_hint(),
    });
    let individual = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: individual_owner,
        collateral_amount: 25 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE * 6 / 100,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: None,
        ordering_hint: OrderingHint {
            previous_id: Some(trove.id),
            next_id: None,
        },
    });
    bo.set_interest_delegate(
        &TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&individual.id),
        &individual.id,
        &delegate,
        &(RATE_SCALE * 3 / 100),
        &(RATE_SCALE * 7 / 100),
        &60,
    );

    let max_ttl = fixture.env.ledger().get().max_entry_ttl;
    fixture
        .env
        .ledger()
        .set_sequence_number(max_ttl - 2_592_000 + 1);
    let manager_key = PersistentStorageKey::BatchManager(manager.clone());
    let batch_key = PersistentStorageKey::Batch(manager.clone());
    let members_key = PersistentStorageKey::BatchMembers(manager);
    let trove_key = PersistentStorageKey::Trove(trove.id);
    let node_key = PersistentStorageKey::Node(trove.id);
    let owner_key = PersistentStorageKey::Owner(trove.id);
    let balance_key = PersistentStorageKey::Balance(owner);
    let delegate_key = PersistentStorageKey::Delegate(individual.id);
    let before_manager = fixture.env.as_contract(&fixture.borrower_operations, || {
        fixture.env.storage().persistent().get_ttl(&manager_key)
    });
    let before_batch = fixture.env.as_contract(&fixture.trove_manager, || {
        fixture.env.storage().persistent().get_ttl(&batch_key)
    });
    let before_members = fixture.env.as_contract(&fixture.trove_manager, || {
        fixture.env.storage().persistent().get_ttl(&members_key)
    });
    let before_trove = fixture.env.as_contract(&fixture.trove_manager, || {
        fixture.env.storage().persistent().get_ttl(&trove_key)
    });
    let before_node = fixture.env.as_contract(&fixture.sorted_troves, || {
        fixture.env.storage().persistent().get_ttl(&node_key)
    });
    let before_owner = fixture.env.as_contract(&fixture.trove_nft, || {
        fixture.env.storage().persistent().get_ttl(&owner_key)
    });
    let before_balance = fixture.env.as_contract(&fixture.trove_nft, || {
        fixture.env.storage().persistent().get_ttl(&balance_key)
    });
    let before_delegate = fixture.env.as_contract(&fixture.borrower_operations, || {
        fixture.env.storage().persistent().get_ttl(&delegate_key)
    });

    bo.extend_trove_ttl(&trove.id);
    bo.extend_trove_ttl(&individual.id);

    let after_manager = fixture.env.as_contract(&fixture.borrower_operations, || {
        fixture.env.storage().persistent().get_ttl(&manager_key)
    });
    let after_batch = fixture.env.as_contract(&fixture.trove_manager, || {
        fixture.env.storage().persistent().get_ttl(&batch_key)
    });
    let after_members = fixture.env.as_contract(&fixture.trove_manager, || {
        fixture.env.storage().persistent().get_ttl(&members_key)
    });
    let after_trove = fixture.env.as_contract(&fixture.trove_manager, || {
        fixture.env.storage().persistent().get_ttl(&trove_key)
    });
    let after_node = fixture.env.as_contract(&fixture.sorted_troves, || {
        fixture.env.storage().persistent().get_ttl(&node_key)
    });
    let after_owner = fixture.env.as_contract(&fixture.trove_nft, || {
        fixture.env.storage().persistent().get_ttl(&owner_key)
    });
    let after_balance = fixture.env.as_contract(&fixture.trove_nft, || {
        fixture.env.storage().persistent().get_ttl(&balance_key)
    });
    let after_delegate = fixture.env.as_contract(&fixture.borrower_operations, || {
        fixture.env.storage().persistent().get_ttl(&delegate_key)
    });
    assert!(after_manager > before_manager);
    assert!(after_batch > before_batch);
    assert!(after_members > before_members);
    assert!(after_trove > before_trove);
    assert!(after_node > before_node);
    assert!(after_owner > before_owner);
    assert!(after_balance > before_balance);
    assert!(after_delegate > before_delegate);
}

#[test]
fn second_batch_opening_quotes_from_the_settled_batch() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let first_owner = Address::generate(&fixture.env);
    let second_owner = Address::generate(&fixture.env);
    for owner in [&first_owner, &second_owner] {
        mint_collateral(&fixture, owner, 30 * UNIT);
    }
    let rate = RATE_SCALE / 20;
    let management_fee = RATE_SCALE / 100;
    let borrowed_amount = 1_000 * UNIT;
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60_u64,
        &rate,
        &management_fee,
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let first = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: first_owner,
        collateral_amount: 25 * UNIT,
        borrowed_amount,
        annual_interest_rate: rate,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager.clone()),
        ordering_hint: empty_hint(),
    });

    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(100 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let latest_batch = trove_manager.latest_batch(&manager);
    assert!(latest_batch.accrued_interest > 0);
    assert!(latest_batch.accrued_management_fee > 0);

    let mut quote_change = TroveChange::zero();
    quote_change.debt_increase = borrowed_amount;
    quote_change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
    quote_change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
    quote_change.new_weighted_recorded_debt = latest_batch
        .debt_without_redistribution
        .checked_add(borrowed_amount)
        .unwrap()
        .checked_mul(rate)
        .unwrap();
    let average_rate = ActivePoolClient::new(&fixture.env, &fixture.active_pool)
        .approximate_average_rate(&quote_change);
    let expected_fee = annual_interest_floor(
        &fixture.env,
        borrowed_amount,
        average_rate,
        risk_parameters().upfront_interest_period,
    )
    .unwrap();
    assert!(expected_fee > 0);

    let active_count = trove_manager.active_count();
    let pool_collateral =
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).accounted_collateral();
    let owner_collateral =
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&second_owner);
    let request = BorrowerOpenTroveRequest {
        owner: second_owner.clone(),
        collateral_amount: 25 * UNIT,
        borrowed_amount,
        annual_interest_rate: rate,
        maximum_upfront_fee: expected_fee - 1,
        batch_manager: Some(manager.clone()),
        ordering_hint: OrderingHint {
            previous_id: Some(first.id),
            next_id: None,
        },
    };
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_open_trove(&request),
        Err(Ok(Error::UpfrontFeeTooHigh))
    );
    assert_eq!(trove_manager.active_count(), active_count);
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).accounted_collateral(),
        pool_collateral
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&second_owner),
        owner_collateral
    );

    let mut accepted = request;
    accepted.maximum_upfront_fee = expected_fee;
    fixture.env.cost_estimate().budget().reset_unlimited();
    let second = bo.open_trove(&accepted);
    assert_eq!(second.id, first.id + 1);
    assert_eq!(
        trove_manager.latest_batch(&manager).batch.recorded_debt,
        latest_batch
            .debt_without_redistribution
            .checked_add(borrowed_amount)
            .and_then(|value| value.checked_add(expected_fee))
            .unwrap()
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&second_owner),
        borrowed_amount
    );
}

#[test]
fn batch_adjustment_quotes_from_settled_batch_with_management_fee_and_redistribution() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    let risky_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 35 * UNIT);
    mint_collateral(&fixture, &risky_owner, 12 * UNIT);
    let rate = RATE_SCALE / 20;
    let management_fee = RATE_SCALE / 100;
    let debt_increase = 100 * UNIT;
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &rate,
        &management_fee,
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount: 30 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: rate,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager.clone()),
        ordering_hint: empty_hint(),
    });
    fixture.env.cost_estimate().budget().reset_unlimited();
    let risky = bo.open_trove(&open_request(
        &risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(trove.id),
            next_id: None,
        },
    ));
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&fixture.admin, &(80 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    BranchManagerClient::new(&fixture.env, &fixture.branch_manager).batch_liquidate_troves(
        &Address::generate(&fixture.env),
        &soroban_sdk::vec![&fixture.env, risky.id],
    );
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    oracle.set_price(&fixture.admin, &(100 * PRICE_SCALE));

    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let latest_trove = trove_manager.latest_trove(&trove.id);
    let latest_batch = trove_manager.latest_batch(&manager);
    assert!(latest_trove.redistributed_debt_gain > 0);
    assert!(latest_batch.accrued_management_fee > 0);

    let future_batch_debt = latest_batch
        .debt_without_redistribution
        .checked_add(latest_trove.redistributed_debt_gain)
        .and_then(|value| value.checked_add(debt_increase))
        .unwrap();
    let mut quote_change = TroveChange::zero();
    quote_change.debt_increase = debt_increase;
    quote_change.redist_debt_gain = latest_trove.redistributed_debt_gain;
    quote_change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
    quote_change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
    quote_change.new_weighted_recorded_debt = future_batch_debt.checked_mul(rate).unwrap();
    quote_change.old_weighted_batch_fee = latest_batch.weighted_management_fee;
    quote_change.new_weighted_batch_fee = future_batch_debt.checked_mul(management_fee).unwrap();
    let expected_average = ActivePoolClient::new(&fixture.env, &fixture.active_pool)
        .approximate_average_rate(&quote_change);
    let expected_fee = annual_interest_floor(
        &fixture.env,
        debt_increase,
        expected_average,
        risk_parameters().upfront_interest_period,
    )
    .unwrap();

    let mut incomplete_change = TroveChange::zero();
    incomplete_change.debt_increase = debt_increase;
    incomplete_change.redist_debt_gain = latest_trove.redistributed_debt_gain;
    incomplete_change.new_weighted_recorded_debt = debt_increase.checked_mul(rate).unwrap();
    let incomplete_average = ActivePoolClient::new(&fixture.env, &fixture.active_pool)
        .approximate_average_rate(&incomplete_change);
    let incomplete_fee = annual_interest_floor(
        &fixture.env,
        debt_increase,
        incomplete_average,
        risk_parameters().upfront_interest_period,
    )
    .unwrap();
    assert_ne!(expected_fee, incomplete_fee);

    let request = BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: expected_fee - 1,
        ordering_hint: empty_hint(),
    };
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_adjust_trove(&request),
        Err(Ok(Error::UpfrontFeeTooHigh))
    );

    let mut accepted = request;
    accepted.maximum_upfront_fee = expected_fee;
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.adjust_trove(&accepted);
    assert_eq!(
        trove_manager.latest_batch(&manager).batch.recorded_debt,
        future_batch_debt.checked_add(expected_fee).unwrap()
    );
}

#[test]
fn switching_between_batches_quotes_both_settled_aggregates() {
    let fixture = setup();
    let old_manager = Address::generate(&fixture.env);
    let new_manager = Address::generate(&fixture.env);
    let moving_owner = Address::generate(&fixture.env);
    let target_owner = Address::generate(&fixture.env);
    for owner in [&moving_owner, &target_owner] {
        mint_collateral(&fixture, owner, 35 * UNIT);
    }
    let old_rate = RATE_SCALE * 4 / 100;
    let new_rate = RATE_SCALE * 8 / 100;
    let old_management_fee = RATE_SCALE / 100;
    let new_management_fee = RATE_SCALE * 2 / 100;
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    bo.register_batch_manager(
        &old_manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &old_rate,
        &old_management_fee,
    );
    bo.register_batch_manager(
        &new_manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &new_rate,
        &new_management_fee,
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let moving = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: moving_owner.clone(),
        collateral_amount: 30 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: old_rate,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(old_manager.clone()),
        ordering_hint: empty_hint(),
    });
    fixture.env.cost_estimate().budget().reset_unlimited();
    let target = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: target_owner,
        collateral_amount: 30 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: new_rate,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(new_manager.clone()),
        ordering_hint: OrderingHint {
            previous_id: Some(moving.id),
            next_id: None,
        },
    });
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(100 * PRICE_SCALE));

    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let latest_trove = trove_manager.latest_trove(&moving.id);
    let old_batch = trove_manager.latest_batch(&old_manager);
    let new_batch = trove_manager.latest_batch(&new_manager);
    assert!(old_batch.accrued_management_fee > 0);
    assert!(new_batch.accrued_management_fee > 0);
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let old_manager_balance = star_usd.balance(&old_manager);
    let new_manager_balance = star_usd.balance(&new_manager);
    let trove_batch_debt = latest_trove
        .entire_debt
        .checked_sub(latest_trove.redistributed_debt_gain)
        .unwrap();
    let remaining_old_debt = old_batch
        .debt_without_redistribution
        .checked_sub(trove_batch_debt)
        .unwrap();
    let future_new_debt = new_batch
        .debt_without_redistribution
        .checked_add(latest_trove.entire_debt)
        .unwrap();

    let mut quote_change = TroveChange::zero();
    quote_change.redist_debt_gain = latest_trove.redistributed_debt_gain;
    quote_change.accrued_batch_management_fee = old_batch
        .accrued_management_fee
        .checked_add(new_batch.accrued_management_fee)
        .unwrap();
    quote_change.old_weighted_recorded_debt = old_batch
        .weighted_recorded_debt
        .checked_add(new_batch.weighted_recorded_debt)
        .unwrap();
    quote_change.new_weighted_recorded_debt = remaining_old_debt
        .checked_mul(old_rate)
        .and_then(|value| value.checked_add(future_new_debt.checked_mul(new_rate)?))
        .unwrap();
    quote_change.old_weighted_batch_fee = old_batch
        .weighted_management_fee
        .checked_add(new_batch.weighted_management_fee)
        .unwrap();
    quote_change.new_weighted_batch_fee = remaining_old_debt
        .checked_mul(old_management_fee)
        .and_then(|value| value.checked_add(future_new_debt.checked_mul(new_management_fee)?))
        .unwrap();
    let expected_average = ActivePoolClient::new(&fixture.env, &fixture.active_pool)
        .approximate_average_rate(&quote_change);
    let expected_fee = annual_interest_floor(
        &fixture.env,
        latest_trove.entire_debt,
        expected_average,
        risk_parameters().upfront_interest_period,
    )
    .unwrap();

    let mut incomplete_change = TroveChange::zero();
    incomplete_change.old_weighted_recorded_debt = latest_trove.weighted_recorded_debt;
    incomplete_change.new_weighted_recorded_debt =
        latest_trove.entire_debt.checked_mul(new_rate).unwrap();
    let incomplete_average = ActivePoolClient::new(&fixture.env, &fixture.active_pool)
        .approximate_average_rate(&incomplete_change);
    let incomplete_fee = annual_interest_floor(
        &fixture.env,
        latest_trove.entire_debt,
        incomplete_average,
        risk_parameters().upfront_interest_period,
    )
    .unwrap();
    assert_ne!(expected_fee, incomplete_fee);

    let request = BatchSwitchRequest {
        owner: moving_owner,
        trove_id: moving.id,
        new_batch_manager: Some(new_manager.clone()),
        individual_interest_rate: old_rate,
        maximum_upfront_fee: expected_fee - 1,
        ordering_hint: OrderingHint {
            previous_id: None,
            next_id: Some(target.id),
        },
    };
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_switch_batch(&request),
        Err(Ok(Error::UpfrontFeeTooHigh))
    );

    let mut accepted = request;
    accepted.maximum_upfront_fee = expected_fee;
    fixture.env.cost_estimate().budget().reset_unlimited();
    let switched = bo.switch_batch(&accepted);
    assert_eq!(switched.batch_manager, Some(new_manager.clone()));
    assert_eq!(
        trove_manager.latest_batch(&old_manager).batch.recorded_debt,
        0
    );
    assert_eq!(
        trove_manager.latest_batch(&new_manager).batch.recorded_debt,
        future_new_debt.checked_add(expected_fee).unwrap()
    );
    assert_eq!(
        star_usd.balance(&old_manager) - old_manager_balance,
        old_batch.accrued_management_fee
    );
    assert_eq!(
        star_usd.balance(&new_manager) - new_manager_balance,
        new_batch.accrued_management_fee
    );
}

#[test]
fn multi_member_batch_transitions_preserve_shares_debt_and_collateral() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owners = [
        Address::generate(&fixture.env),
        Address::generate(&fixture.env),
        Address::generate(&fixture.env),
    ];
    for owner in &owners {
        mint_collateral(&fixture, owner, 40 * UNIT);
    }
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );

    let mut ids = [0_u32; 3];
    let mut previous = None;
    for (index, owner) in owners.iter().enumerate() {
        fixture.env.cost_estimate().budget().reset_unlimited();
        let trove = bo.open_trove(&BorrowerOpenTroveRequest {
            owner: owner.clone(),
            collateral_amount: 30 * UNIT,
            borrowed_amount: (1_000 + i128::try_from(index).unwrap() * 200) * UNIT,
            annual_interest_rate: RATE_SCALE / 20,
            maximum_upfront_fee: 100 * UNIT,
            batch_manager: Some(manager.clone()),
            ordering_hint: OrderingHint {
                previous_id: previous,
                next_id: None,
            },
        });
        ids[index] = trove.id;
        previous = Some(trove.id);
    }

    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 90 * 24 * 60 * 60);
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(100 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.adjust_trove(&BorrowerAdjustTroveRequest {
        caller: owners[0].clone(),
        trove_id: ids[0],
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 100 * UNIT,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    });
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.adjust_trove(&BorrowerAdjustTroveRequest {
        caller: owners[1].clone(),
        trove_id: ids[1],
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 200 * UNIT,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    });

    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let debt_before_leave = trove_manager.latest_trove(&ids[2]).entire_debt;
    fixture.env.cost_estimate().budget().reset_unlimited();
    let left = bo.switch_batch(&BatchSwitchRequest {
        owner: owners[2].clone(),
        trove_id: ids[2],
        new_batch_manager: None,
        individual_interest_rate: RATE_SCALE * 7 / 100,
        maximum_upfront_fee: 0,
        ordering_hint: OrderingHint {
            previous_id: Some(ids[1]),
            next_id: None,
        },
    });
    assert_eq!(left.debt, debt_before_leave);

    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.switch_batch(&BatchSwitchRequest {
        owner: owners[2].clone(),
        trove_id: ids[2],
        new_batch_manager: Some(manager.clone()),
        individual_interest_rate: RATE_SCALE * 7 / 100,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: OrderingHint {
            previous_id: Some(ids[1]),
            next_id: None,
        },
    });

    let hints = soroban_sdk::vec![
        &fixture.env,
        empty_hint(),
        OrderingHint {
            previous_id: Some(ids[0]),
            next_id: None,
        },
        OrderingHint {
            previous_id: Some(ids[1]),
            next_id: None,
        }
    ];
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.set_batch_parameters(&BatchUpdateRequest {
        manager: manager.clone(),
        annual_interest_rate: RATE_SCALE * 6 / 100,
        annual_management_fee: RATE_SCALE / 200,
        maximum_upfront_fee: 0,
        ordering_hints: hints,
    });

    let latest_batch = trove_manager.latest_batch(&manager);
    let troves = [
        trove_manager.latest_trove(&ids[0]),
        trove_manager.latest_trove(&ids[1]),
        trove_manager.latest_trove(&ids[2]),
    ];
    let total_shares = troves
        .iter()
        .map(|latest| latest.trove.batch_debt_shares)
        .sum::<i128>();
    let total_debt = troves.iter().map(|latest| latest.entire_debt).sum::<i128>();
    let total_collateral = troves
        .iter()
        .map(|latest| latest.entire_collateral)
        .sum::<i128>();
    assert_eq!(latest_batch.batch.total_debt_shares, total_shares);
    assert_eq!(latest_batch.batch.collateral, total_collateral);
    assert!(total_debt <= latest_batch.debt_without_redistribution);
    assert!(latest_batch.debt_without_redistribution - total_debt <= 3);

    let active_pool = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    assert_eq!(active_pool.accounted_collateral(), total_collateral);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&fixture.active_pool),
        total_collateral
    );
    assert!((active_pool.debt() - latest_batch.debt_without_redistribution).abs() <= 3);
}

#[test]
fn contract_owned_trove_uses_real_nested_authorization() {
    let fixture = setup();
    let proxy = fixture.env.register(BorrowerProxy, ());
    mint_collateral(&fixture, &proxy, 20 * UNIT);
    fixture.env.set_auths(&[]);
    fixture.env.cost_estimate().budget().reset_unlimited();

    let trove = BorrowerProxyClient::new(&fixture.env, &proxy).open(
        &fixture.borrower_operations,
        &fixture.active_pool,
        &fixture.collateral,
        &open_request(
            &proxy,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ),
    );

    assert_eq!(
        TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&trove.id),
        proxy
    );
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn stability_pool_reserve_is_not_locked_from_its_depositor() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations).open_trove(
        &open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ),
    );
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    fixture.env.cost_estimate().budget().reset_unlimited();
    pool.provide(&owner, &(900 * UNIT), &true);
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(pool.withdraw(&owner, &(900 * UNIT), &true), 900 * UNIT);
    assert_eq!(pool.total_deposits(), 0);
    assert!(TokenClient::new(&fixture.env, &fixture.star_usd).balance(&owner) >= 1_000 * UNIT);
    assert!(pool.yield_owed() <= 1);
}

#[test]
fn normal_redemption_starts_at_lowest_rate_and_creates_a_zombie() {
    let fixture = setup();
    let low_rate_owner = Address::generate(&fixture.env);
    let high_rate_owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    mint_collateral(&fixture, &low_rate_owner, 25 * UNIT);
    mint_collateral(&fixture, &high_rate_owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let low = bo.open_trove(&open_request(
        &low_rate_owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 50,
        empty_hint(),
    ));
    bo.set_interest_delegate(
        &low_rate_owner,
        &low.id,
        &delegate,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let high = bo.open_trove(&open_request(
        &high_rate_owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 10,
        OrderingHint {
            previous_id: Some(low.id),
            next_id: None,
        },
    ));
    let high_before = TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .latest_trove(&high.id)
        .entire_debt;
    let low_before = TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .latest_trove(&low.id)
        .entire_debt;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    star_usd.transfer(
        &high_rate_owner,
        MuxedAddress::from(low_rate_owner.clone()),
        &(low_before - star_usd.balance(&low_rate_owner)),
    );

    fixture.env.cost_estimate().budget().reset_unlimited();
    let result = CollateralRegistryClient::new(&fixture.env, &fixture.registry).redeem_collateral(
        &low_rate_owner,
        &low_before,
        &RATE_SCALE,
        &1_u32,
    );
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    assert_eq!(result.redeemed_debt, low_before);
    let redeemed = manager.trove(&low.id);
    assert_eq!(redeemed.status, TroveStatus::Zombie);
    assert_eq!(redeemed.debt, 0);
    assert!(redeemed.collateral > 0);
    assert!(redeemed.stake > 0);
    assert_eq!(manager.last_zombie_trove(), None);
    assert_eq!(
        TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&low.id),
        low_rate_owner
    );
    assert_eq!(
        bo.try_adjust_trove(&BorrowerAdjustTroveRequest {
            caller: delegate,
            trove_id: low.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: 0,
                debt_increase: 0,
                debt_repayment: 0,
            },
            new_annual_rate: Some(RATE_SCALE * 3 / 100),
            maximum_upfront_fee: 100 * UNIT,
            ordering_hint: empty_hint(),
        }),
        Err(Ok(Error::TroveNotActive))
    );
    assert_eq!(manager.latest_trove(&high.id).entire_debt, high_before);
    assert_eq!(
        SortedTrovesClient::new(&fixture.env, &fixture.sorted_troves).head(),
        Some(high.id)
    );

    // A zero-debt, collateral-bearing zombie still participates in future
    // redistribution until its owner closes it.
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(40 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let liquidation = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, high.id],
        );
    assert_eq!(liquidation.troves_liquidated, 1);
    let zombie_after = manager.latest_trove(&low.id);
    assert!(zombie_after.redistributed_collateral_gain > 0);
    assert!(zombie_after.redistributed_debt_gain > 0);
}

#[test]
fn shutdown_freezes_interest_and_enables_urgent_redemption() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    let trove = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .open_trove(&open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ));
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 7 * 24 * 60 * 60);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    branch.pause_minting_debt(&fixture.admin);
    assert!(ActivePoolClient::new(&fixture.env, &fixture.active_pool).pending_interest() > 0);
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(49 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let shutdown_at = branch.shutdown();
    assert!(shutdown_at > 0);
    assert_eq!(branch.shutdown_price(), 49 * PRICE_SCALE);
    fixture
        .env
        .ledger()
        .set_timestamp(shutdown_at + 31 * 24 * 60 * 60);
    assert!(oracle.try_price().is_err());
    oracle.simulate_failure(&fixture.admin, &fixture.branch_manager);
    let redemption_state = branch.redemption_state();
    assert!(!redemption_state.redeemable);
    assert_eq!(redemption_state.price, 0);
    assert_eq!(redemption_state.unbacked_debt, 0);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let delegate = Address::generate(&fixture.env);
    assert_eq!(
        bo.try_set_interest_delegate(
            &owner,
            &trove.id,
            &delegate,
            &(RATE_SCALE / 100),
            &(RATE_SCALE / 10),
            &60,
        ),
        Err(Ok(Error::ProtocolShutdown))
    );
    assert_eq!(bo.interest_delegate(&trove.id), None);
    let batch_manager = Address::generate(&fixture.env);
    assert_eq!(
        bo.try_register_batch_manager(
            &batch_manager,
            &(RATE_SCALE / 100),
            &(RATE_SCALE / 10),
            &60,
            &(RATE_SCALE / 20),
            &(RATE_SCALE / 100),
        ),
        Err(Ok(Error::ProtocolShutdown))
    );
    assert_eq!(bo.interest_batch_manager(&batch_manager), None);
    let before = TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .latest_trove(&trove.id)
        .entire_debt;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);

    // A failure after custody and trove traversal must roll back both the
    // token transfer and every trove mutation.
    let failed_amount = 100 * UNIT;
    let trove_ids = soroban_sdk::vec![&fixture.env, trove.id];
    let star_before_failure = star_usd.balance(&owner);
    fixture.env.set_auths(&[]);
    let failed_transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            &owner,
            MuxedAddress::from(fixture.branch_manager.clone()),
            failed_amount,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let failed_sub_invokes = [failed_transfer];
    let failed_redeem = MockAuthInvoke {
        contract: &fixture.branch_manager,
        fn_name: "urgent_redemption",
        args: (&owner, failed_amount, trove_ids.clone(), i128::MAX).into_val(&fixture.env),
        sub_invokes: &failed_sub_invokes,
    };
    let failed_auths = [MockAuth {
        address: &owner,
        invoke: &failed_redeem,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert!(branch
        .mock_auths(&failed_auths)
        .try_urgent_redemption(&owner, &failed_amount, &trove_ids, &i128::MAX)
        .is_err());
    assert_eq!(star_usd.balance(&owner), star_before_failure);
    assert_eq!(star_usd.balance(&fixture.branch_manager), 0);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .latest_trove(&trove.id)
            .entire_debt,
        before
    );

    // Request more than the selected trove can consume. The exact burn is
    // dynamic, while the account signs only the stable request transfer.
    let amount = before + 100 * UNIT;
    fixture.env.mock_all_auths();
    let current_balance = star_usd.balance(&owner);
    if current_balance < amount {
        StellarAssetClient::new(&fixture.env, &fixture.star_usd)
            .mint(&owner, &(amount - current_balance));
    }
    let star_before = star_usd.balance(&owner);
    fixture.env.set_auths(&[]);
    let token_transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            &owner,
            MuxedAddress::from(fixture.branch_manager.clone()),
            amount,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let sub_invokes = [token_transfer];
    let redeem_invoke = MockAuthInvoke {
        contract: &fixture.branch_manager,
        fn_name: "urgent_redemption",
        args: (&owner, amount, trove_ids.clone(), 0_i128).into_val(&fixture.env),
        sub_invokes: &sub_invokes,
    };
    let auths = [MockAuth {
        address: &owner,
        invoke: &redeem_invoke,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    let result = branch
        .mock_auths(&auths)
        .urgent_redemption(&owner, &amount, &trove_ids, &0);
    let after = TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .latest_trove(&trove.id)
        .entire_debt;
    assert!(result.redeemed_debt > 0);
    assert!(result.redeemed_debt < amount);
    assert_eq!(before - after, result.redeemed_debt);
    assert_eq!(star_usd.balance(&owner), star_before - result.redeemed_debt);
    assert_eq!(star_usd.balance(&fixture.branch_manager), 0);
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .latest_trove(&trove.id)
            .entire_debt,
        after
    );
}

#[test]
fn risk_parameter_changes_are_cancelable_timelocked_and_sync_pool_reserve() {
    let fixture = setup();
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let mut invalid_parameters = branch.risk_parameters();
    invalid_parameters.collateral_gas_comp_cap = 0;
    assert_eq!(
        branch.try_propose_risk_parameters(&fixture.admin, &invalid_parameters),
        Err(Ok(branch_manager::Error::InvalidRiskParameters))
    );
    assert!(branch.pending_risk_parameters().is_none());

    invalid_parameters = branch.risk_parameters();
    invalid_parameters.collateral_gas_comp_divisor = 1;
    assert_eq!(
        branch.try_propose_risk_parameters(&fixture.admin, &invalid_parameters),
        Err(Ok(branch_manager::Error::InvalidRiskParameters))
    );
    assert!(branch.pending_risk_parameters().is_none());

    let mut parameters = branch.risk_parameters();
    parameters.minimum_stability_pool_balance = 2 * UNIT;
    parameters.stability_pool_yield_split = RATE_SCALE / 3;

    branch.propose_risk_parameters(&fixture.admin, &parameters);
    assert!(branch.pending_risk_parameters().is_some());
    branch.cancel_risk_parameters(&fixture.admin);
    assert!(branch.pending_risk_parameters().is_none());

    branch.propose_risk_parameters(&fixture.admin, &parameters);
    assert!(branch.try_execute_risk_parameters().is_err());
    let executable_at = branch.pending_risk_parameters().unwrap().executable_at;
    fixture.env.ledger().set_timestamp(executable_at);
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(branch.execute_risk_parameters(), parameters);
    assert_eq!(
        StabilityPoolClient::new(&fixture.env, &fixture.stability_pool).minimum_reserve(),
        2 * UNIT
    );
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).stability_pool_yield_split(),
        RATE_SCALE / 3
    );

    branch.pause_minting_debt(&fixture.admin);
    assert!(!branch.minting_debt_allowed());
    branch.unpause_minting_debt(&fixture.admin);
    assert!(branch.minting_debt_allowed());
}

#[test]
fn batch_fees_kicks_and_parameter_updates_follow_protocol_rules() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount: 25 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager.clone()),
        ordering_hint: empty_hint(),
    });

    let caller = Address::generate(&fixture.env);
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_kick_from_batch(&caller, &trove.id, &empty_hint()),
        Err(Ok(Error::BatchShareRatioNotExceeded))
    );

    let trove_manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let debt_before_leave = trove_manager.latest_trove(&trove.id).entire_debt;
    fixture.env.cost_estimate().budget().reset_unlimited();
    let left = bo.switch_batch(&BatchSwitchRequest {
        owner: owner.clone(),
        trove_id: trove.id,
        new_batch_manager: None,
        individual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    });
    assert_eq!(left.batch_manager, None);
    assert_eq!(left.debt, debt_before_leave);

    let debt_before_join = trove_manager.latest_trove(&trove.id).entire_debt;
    fixture.env.cost_estimate().budget().reset_unlimited();
    let joined = bo.switch_batch(&BatchSwitchRequest {
        owner: owner.clone(),
        trove_id: trove.id,
        new_batch_manager: Some(manager.clone()),
        individual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    });
    assert_eq!(joined.batch_manager, Some(manager.clone()));
    let debt_after_join = trove_manager.latest_trove(&trove.id).entire_debt;
    assert!(debt_after_join > debt_before_join);

    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 60);
    let before_early_rate_change = trove_manager.latest_batch(&manager);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let batch = bo.set_batch_parameters(&BatchUpdateRequest {
        manager: manager.clone(),
        annual_interest_rate: RATE_SCALE * 6 / 100,
        annual_management_fee: RATE_SCALE / 200,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hints: soroban_sdk::vec![&fixture.env, empty_hint()],
    });
    assert_eq!(batch.annual_interest_rate, RATE_SCALE * 6 / 100);
    assert_eq!(batch.annual_management_fee, RATE_SCALE / 200);
    assert!(batch.recorded_debt > before_early_rate_change.debt_without_redistribution);

    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_switch_batch(&BatchSwitchRequest {
            owner: owner.clone(),
            trove_id: trove.id,
            new_batch_manager: None,
            individual_interest_rate: RATE_SCALE / 20,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        }),
        Err(Ok(Error::UpfrontFeeTooHigh))
    );
    let latest = trove_manager.latest_trove(&trove.id);
    assert_eq!(latest.trove.batch_manager, Some(manager.clone()));
    // The view reports the batch's rate, as Ebisu's getLatestTroveData does;
    // the stored record keeps the trove's own raw rate.
    assert_eq!(latest.trove.annual_interest_rate, RATE_SCALE * 6 / 100);
    assert_ne!(
        trove_manager.trove(&trove.id).annual_interest_rate,
        RATE_SCALE * 6 / 100
    );

    let rate_change_at = batch.last_rate_change_at;
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 10);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let fee_only = bo.set_batch_parameters(&BatchUpdateRequest {
        manager: manager.clone(),
        annual_interest_rate: RATE_SCALE * 6 / 100,
        annual_management_fee: RATE_SCALE / 400,
        maximum_upfront_fee: 0,
        ordering_hints: soroban_sdk::vec![&fixture.env, empty_hint()],
    });
    assert_eq!(fee_only.last_rate_change_at, rate_change_at);

    fixture
        .env
        .ledger()
        .set_timestamp(rate_change_at + risk_parameters().rate_change_cooldown);
    let before_late_rate_change = trove_manager.latest_batch(&manager);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let late_rate_change = bo.set_batch_parameters(&BatchUpdateRequest {
        manager: manager.clone(),
        annual_interest_rate: RATE_SCALE * 7 / 100,
        annual_management_fee: RATE_SCALE / 400,
        maximum_upfront_fee: 0,
        ordering_hints: soroban_sdk::vec![&fixture.env, empty_hint()],
    });
    assert_eq!(
        late_rate_change.recorded_debt,
        before_late_rate_change.debt_without_redistribution
    );

    fixture.env.ledger().set_timestamp(
        late_rate_change.last_rate_change_at + risk_parameters().rate_change_cooldown,
    );
    let debt_before_late_leave = trove_manager.latest_trove(&trove.id).entire_debt;
    fixture.env.cost_estimate().budget().reset_unlimited();
    let late_leave = bo.switch_batch(&BatchSwitchRequest {
        owner,
        trove_id: trove.id,
        new_batch_manager: None,
        individual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    });
    assert_eq!(late_leave.batch_manager, None);
    assert_eq!(late_leave.debt, debt_before_late_leave);
    let latest = trove_manager.latest_trove(&trove.id);
    assert_eq!(latest.trove.batch_manager, None);
    assert_eq!(latest.trove.annual_interest_rate, RATE_SCALE / 20);
}

#[test]
fn batch_kick_requires_caller_authorization_and_is_blocked_after_shutdown() {
    let fixture = setup();
    let caller = Address::generate(&fixture.env);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);

    fixture.env.set_auths(&[]);
    assert!(bo.try_kick_from_batch(&caller, &1, &empty_hint()).is_err());

    fixture.env.mock_all_auths();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove = bo.open_trove(&BorrowerOpenTroveRequest {
        owner,
        collateral_amount: 25 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager),
        ordering_hint: empty_hint(),
    });

    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(39 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    BranchManagerClient::new(&fixture.env, &fixture.branch_manager).shutdown();

    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_kick_from_batch(&caller, &trove.id, &empty_hint()),
        Err(Ok(Error::ProtocolShutdown))
    );
}

#[test]
fn liquidation_surplus_is_claimable_by_the_trove_owner() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let risky_owner = Address::generate(&fixture.env);
    let liquidator = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 30 * UNIT);
    mint_collateral(&fixture, &risky_owner, 135 * UNIT / 10);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = bo.open_trove(&open_request(
        &safe_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 25,
        empty_hint(),
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let risky = bo.open_trove(&open_request(
        &risky_owner,
        135 * UNIT / 10,
        1_000 * UNIT,
        RATE_SCALE / 20,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    StabilityPoolClient::new(&fixture.env, &fixture.stability_pool).provide(
        &safe_owner,
        &(900 * UNIT),
        &true,
    );
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(80 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(&liquidator, &soroban_sdk::vec![&fixture.env, risky.id]);

    let surplus = CollSurplusPoolClient::new(&fixture.env, &fixture.collateral_surplus_pool)
        .claimable(&risky_owner);
    assert!(surplus > 0);
    fixture.env.set_auths(&[]);
    assert!(bo.try_claim_surplus(&risky_owner).is_err());
    assert_eq!(
        CollSurplusPoolClient::new(&fixture.env, &fixture.collateral_surplus_pool)
            .claimable(&risky_owner),
        surplus
    );

    let pool_claim = MockAuthInvoke {
        contract: &fixture.collateral_surplus_pool,
        fn_name: "claim",
        args: (&fixture.borrower_operations, &risky_owner).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let claim_sub_invocations = [pool_claim];
    let claim = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "claim_surplus",
        args: (&risky_owner,).into_val(&fixture.env),
        sub_invokes: &claim_sub_invocations,
    };
    let claim_auth = [MockAuth {
        address: &risky_owner,
        invoke: &claim,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.mock_auths(&claim_auth).claim_surplus(&risky_owner),
        surplus
    );
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&risky_owner),
        surplus
    );
}

#[test]
fn interest_delegate_is_rate_bounded_and_cannot_move_tokens() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    bo.set_interest_delegate(
        &owner,
        &trove.id,
        &delegate,
        &(RATE_SCALE * 3 / 100),
        &(RATE_SCALE * 7 / 100),
        &60,
    );
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 60);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let adjusted = bo.adjust_trove(&BorrowerAdjustTroveRequest {
        caller: delegate.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: Some(RATE_SCALE * 6 / 100),
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    });
    assert_eq!(adjusted.annual_interest_rate, RATE_SCALE * 6 / 100);
    assert!(bo
        .try_adjust_trove(&BorrowerAdjustTroveRequest {
            caller: delegate,
            trove_id: trove.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: UNIT,
                debt_increase: 0,
                debt_repayment: 0,
            },
            new_annual_rate: None,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        })
        .is_err());
}

#[test]
fn nft_transfer_moves_trove_authority_and_clears_interest_delegate() {
    let fixture = setup();
    let old_owner = Address::generate(&fixture.env);
    let new_owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    mint_collateral(&fixture, &old_owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &old_owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    bo.set_interest_delegate(
        &old_owner,
        &trove.id,
        &delegate,
        &(RATE_SCALE * 3 / 100),
        &(RATE_SCALE * 7 / 100),
        &60,
    );
    assert!(bo.interest_delegate(&trove.id).is_some());

    // Passing the NFT address as data is not contract authorization. Only an
    // invocation actually originating from TroveNFT may clear the delegate.
    fixture.env.set_auths(&[]);
    assert!(bo
        .try_on_trove_transfer(&fixture.trove_nft, &trove.id, &old_owner, &new_owner,)
        .is_err());
    assert!(bo.interest_delegate(&trove.id).is_some());

    // Only the NFT owner authorizes the root transfer. The nested NFT ->
    // BorrowerOperations callback authenticates the NFT contract itself.
    fixture.env.set_auths(&[]);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let args = (&old_owner, &new_owner, trove.id).into_val(&fixture.env);
    let invoke = MockAuthInvoke {
        contract: &fixture.trove_nft,
        fn_name: "transfer",
        args,
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: &old_owner,
        invoke: &invoke,
    }];
    let nft = TroveNftClient::new(&fixture.env, &fixture.trove_nft);
    nft.mock_auths(&auths)
        .transfer(&old_owner, &new_owner, &trove.id);

    assert_eq!(nft.owner_of(&trove.id), new_owner);
    assert_eq!(bo.interest_delegate(&trove.id), None);

    fixture.env.mock_all_auths();
    assert!(bo
        .try_set_interest_delegate(
            &old_owner,
            &trove.id,
            &delegate,
            &(RATE_SCALE * 3 / 100),
            &(RATE_SCALE * 7 / 100),
            &60,
        )
        .is_err());
    bo.set_interest_delegate(
        &new_owner,
        &trove.id,
        &delegate,
        &(RATE_SCALE * 3 / 100),
        &(RATE_SCALE * 7 / 100),
        &60,
    );
}

#[test]
fn owner_can_close_after_sourcing_the_accrued_debt() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let donor = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    mint_collateral(&fixture, &donor, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.open_trove(&open_request(
        &donor,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(trove.id),
            next_id: None,
        },
    ));
    TokenClient::new(&fixture.env, &fixture.star_usd).transfer(
        &donor,
        MuxedAddress::from(owner.clone()),
        &(100 * UNIT),
    );
    let debt = TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
        .latest_trove(&trove.id)
        .entire_debt;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let star_before = star_usd.balance(&owner);
    assert_eq!(
        bo.try_close_trove(&owner, &trove.id, &(debt - 1)),
        Err(Ok(Error::MaximumDebtExceeded))
    );
    assert_eq!(star_usd.balance(&owner), star_before);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&trove.id)
            .status,
        TroveStatus::Active
    );

    // Only the stable maximum is signed by the account. The exact debt is
    // burned from BorrowerOperations custody under contract authorization, so
    // ledger-time interest cannot invalidate the submitted authorization tree.
    let maximum_debt = debt + 5 * UNIT;
    fixture.env.set_auths(&[]);
    let token_transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            &owner,
            MuxedAddress::from(fixture.borrower_operations.clone()),
            maximum_debt,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let sub_invokes = [token_transfer];
    let close_invoke = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "close_trove",
        args: (&owner, trove.id, maximum_debt).into_val(&fixture.env),
        sub_invokes: &sub_invokes,
    };
    let auths = [MockAuth {
        address: &owner,
        invoke: &close_invoke,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    let result = bo
        .mock_auths(&auths)
        .close_trove(&owner, &trove.id, &maximum_debt);
    assert!(result.debt > 1_000 * UNIT);
    assert_eq!(result.collateral, 25 * UNIT);
    assert_eq!(star_usd.balance(&owner), star_before - result.debt);
    assert_eq!(star_usd.balance(&fixture.borrower_operations), 0);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&trove.id)
            .status,
        TroveStatus::ClosedByOwner
    );
    assert!(TroveNftClient::new(&fixture.env, &fixture.trove_nft)
        .try_owner_of(&trove.id)
        .is_err());
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&owner),
        25 * UNIT
    );
}

#[test]
fn maximum_liquidation_batch_fits_mainnet_invocation_limits() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 40 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = bo.open_trove(&open_request(
        &safe_owner,
        40 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 100,
        empty_hint(),
    ));
    let mut previous = safe.id;
    let mut ids = soroban_sdk::Vec::new(&fixture.env);
    for _ in 0..branch_manager::MAX_LIQUIDATION_BATCH {
        let owner = Address::generate(&fixture.env);
        mint_collateral(&fixture, &owner, 20 * UNIT);
        fixture.env.cost_estimate().budget().reset_unlimited();
        let trove = bo.open_trove(&open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            OrderingHint {
                previous_id: Some(previous),
                next_id: None,
            },
        ));
        previous = trove.id;
        ids.push_back(trove.id);
    }
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    oracle.set_price(&oracle.admin(), &(50 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(&Address::generate(&fixture.env), &ids);
    assert_eq!(
        totals.troves_liquidated,
        branch_manager::MAX_LIQUIDATION_BATCH
    );
}

#[test]
fn maximum_redemption_iterations_preserve_accounting_in_native_fixture() {
    let fixture = setup();
    let redeemer = Address::generate(&fixture.env);
    mint_collateral(&fixture, &redeemer, 400 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let funding_trove = bo.open_trove(&open_request(
        &redeemer,
        400 * UNIT,
        25_000 * UNIT,
        RATE_SCALE / 10,
        empty_hint(),
    ));
    let mut previous = None;
    for _ in 0..1_u32 {
        let owner = Address::generate(&fixture.env);
        mint_collateral(&fixture, &owner, 20 * UNIT);
        fixture.env.cost_estimate().budget().reset_unlimited();
        let trove = bo.open_trove(&open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 100,
            OrderingHint {
                previous_id: previous,
                next_id: Some(funding_trove.id),
            },
        ));
        previous = Some(trove.id);
    }

    fixture.env.cost_estimate().budget().reset_unlimited();
    let result = CollateralRegistryClient::new(&fixture.env, &fixture.registry).redeem_collateral(
        &redeemer,
        &(25_000 * UNIT),
        &RATE_SCALE,
        &1_u32,
    );
    assert!(result.redeemed_debt > 0);
    assert_eq!(result.branches_used, 1);
}

#[test]
fn maximum_batch_rate_update_fits_mainnet_invocation_limits() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    mint_collateral(
        &fixture,
        &owner,
        i128::from(trove_manager::MAX_BATCH_TROVES) * 20 * UNIT,
    );
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    let mut ids = soroban_sdk::Vec::new(&fixture.env);
    let mut previous = None;
    for _ in 0..trove_manager::MAX_BATCH_TROVES {
        fixture.env.cost_estimate().budget().reset_unlimited();
        let trove = bo.open_trove(&BorrowerOpenTroveRequest {
            owner: owner.clone(),
            collateral_amount: 20 * UNIT,
            borrowed_amount: 1_000 * UNIT,
            annual_interest_rate: RATE_SCALE / 20,
            maximum_upfront_fee: 100 * UNIT,
            batch_manager: Some(manager.clone()),
            ordering_hint: OrderingHint {
                previous_id: previous,
                next_id: None,
            },
        });
        previous = Some(trove.id);
        ids.push_back(trove.id);
    }
    let mut hints = soroban_sdk::Vec::new(&fixture.env);
    for index in 0..ids.len() {
        hints.push_back(OrderingHint {
            previous_id: if index == 0 {
                None
            } else {
                Some(ids.get(index - 1).unwrap())
            },
            next_id: None,
        });
    }
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 60);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let updated = bo.set_batch_parameters(&BatchUpdateRequest {
        manager,
        annual_interest_rate: RATE_SCALE * 6 / 100,
        annual_management_fee: RATE_SCALE / 200,
        maximum_upfront_fee: 1_000 * UNIT,
        ordering_hints: hints,
    });
    assert_eq!(updated.annual_interest_rate, RATE_SCALE * 6 / 100);
    assert!(updated.total_debt_shares > 0);
}
