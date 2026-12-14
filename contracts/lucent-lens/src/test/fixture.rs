//! One real XLM branch (every Lucent contract, bound and activated), with the
//! lens registered next to it.
use active_pool::{ActivePool, ActivePoolClient, PoolRoles};
use borrower_operations::{BorrowerOperations, BorrowerOperationsClient, Roles as BorrowerRoles};
use branch_manager::{BranchManager, BranchManagerClient, Roles as BranchManagerRoles};
use coll_surplus_pool::{CollSurplusPool, CollSurplusPoolClient};
use collateral_registry::{Branch, CollateralRegistry, CollateralRegistryClient};
use default_pool::{DefaultPool, DefaultPoolClient};
use protocol_shared::{
    stablecoin::STAR_USD_SCALE,
    troves::{BorrowerOpenTroveRequest, OrderingHint, RiskParameters, Trove, RATE_SCALE},
};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, String,
};
use sorted_troves::{SortedTroves, SortedTrovesClient};
use stability_pool::{Roles as StabilityPoolRoles, StabilityPool, StabilityPoolClient};
use star_usd_controller::{StarUSDController, StarUSDControllerClient};
use trove_manager::{Roles as TroveManagerRoles, TroveManager, TroveManagerClient};
use trove_nft::{Roles as TroveNftRoles, TroveNft, TroveNftClient};
use xlm_usd_test_oracle::{XlmUsdTestOracle, XlmUsdTestOracleClient, PRICE_SCALE};

use crate::{LiquidationTargets, LucentLens, LucentLensClient, RedemptionTargets};

pub const UNIT: i128 = STAR_USD_SCALE;

#[contract]
struct EmptyContract;

#[contractimpl]
impl EmptyContract {
    pub fn ping() -> bool {
        true
    }
}

pub struct Fixture {
    pub env: Env,
    pub admin: Address,
    pub collateral: Address,
    pub price_feed: Address,
    pub stability_pool: Address,
    pub trove_manager: Address,
    pub sorted_troves: Address,
    pub borrower_operations: Address,
    pub branch_manager: Address,
    pub registry: Address,
    pub lens: Address,
}

pub fn risk_parameters() -> RiskParameters {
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

pub fn empty_hint() -> OrderingHint {
    OrderingHint {
        previous_id: None,
        next_id: None,
    }
}

pub fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let admin = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .issuer()
        .address();
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let star_usd = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();

    let registry = env.register(
        CollateralRegistry,
        (&star_usd, &admin, &soroban_sdk::Vec::<Address>::new(&env)),
    );
    let controller = env.register(StarUSDController, (&admin, &star_usd));
    StellarAssetClient::new(&env, &star_usd).set_admin(&controller);
    StarUSDControllerClient::new(&env, &controller).set_collateral_registry(&admin, &registry);

    let price_feed = env.register(
        XlmUsdTestOracle,
        (
            &admin,
            &collateral,
            &(100 * PRICE_SCALE),
            &(30 * 24 * 60 * 60_u64),
        ),
    );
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
            &String::from_str(&env, "https://test.lucent.money/trove/"),
            &String::from_str(&env, "Lucent XLM Trove"),
            &String::from_str(&env, "LUCENTXLM"),
        ),
    );
    // Not bootstrapping: minting is open from the start.
    let branch_manager = env.register(
        BranchManager,
        (&registry, &collateral, &risk_parameters(), &false),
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
            interest_router,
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
        &BorrowerRoles {
            trove_manager: trove_manager.clone(),
            trove_nft: trove_nft.clone(),
            active_pool: active_pool.clone(),
            default_pool: default_pool.clone(),
            collateral_surplus_pool: collateral_surplus_pool.clone(),
            price_feed: price_feed.clone(),
            branch_manager: branch_manager.clone(),
            star_usd_controller: controller,
        },
    );
    let registry_client = CollateralRegistryClient::new(&env, &registry);
    registry_client.set_branch_factory(&admin, &factory);
    registry_client.propose_new_branch(
        &factory,
        &Branch {
            token: collateral.clone(),
            trove_manager: trove_manager.clone(),
            trove_nft,
            stability_pool: stability_pool.clone(),
            borrower_operations: borrower_operations.clone(),
            active_pool: active_pool.clone(),
            branch_manager: branch_manager.clone(),
        },
    );
    let executable_at = registry_client.pending_branch(&collateral).executable_at;
    env.ledger().set_timestamp(executable_at);
    registry_client.execute_new_branch(&factory, &collateral);

    let lens = env.register(LucentLens, ());
    env.cost_estimate().budget().reset_unlimited();

    Fixture {
        env,
        admin,
        collateral,
        price_feed,
        stability_pool,
        trove_manager,
        sorted_troves,
        borrower_operations,
        branch_manager,
        registry,
        lens,
    }
}

impl Fixture {
    pub fn lens(&self) -> LucentLensClient<'_> {
        LucentLensClient::new(&self.env, &self.lens)
    }

    pub fn liquidation_targets(&self) -> LiquidationTargets {
        LiquidationTargets {
            branch_manager: self.branch_manager.clone(),
            trove_manager: self.trove_manager.clone(),
            sorted_troves: self.sorted_troves.clone(),
            price_feed: self.price_feed.clone(),
            stability_pool: self.stability_pool.clone(),
        }
    }

    pub fn redemption_targets(&self) -> RedemptionTargets {
        RedemptionTargets {
            token: self.collateral.clone(),
            branch_manager: self.branch_manager.clone(),
            trove_manager: self.trove_manager.clone(),
            sorted_troves: self.sorted_troves.clone(),
        }
    }

    pub fn set_price(&self, price: i128) {
        XlmUsdTestOracleClient::new(&self.env, &self.price_feed).set_price(&self.admin, &price);
    }

    /// Opens a trove for a fresh owner; rates ascend with `rate_percent`.
    pub fn open_trove(
        &self,
        collateral: i128,
        debt: i128,
        rate_percent: i128,
        hint: OrderingHint,
    ) -> Trove {
        self.open_trove_for(
            &Address::generate(&self.env),
            collateral,
            debt,
            rate_percent,
            hint,
        )
    }

    pub fn open_trove_for(
        &self,
        owner: &Address,
        collateral: i128,
        debt: i128,
        rate_percent: i128,
        hint: OrderingHint,
    ) -> Trove {
        let owner = owner.clone();
        StellarAssetClient::new(&self.env, &self.collateral)
            .mint(&owner, &(collateral + 20 * UNIT));
        BorrowerOperationsClient::new(&self.env, &self.borrower_operations).open_trove(
            &BorrowerOpenTroveRequest {
                owner,
                collateral_amount: collateral,
                borrowed_amount: debt,
                annual_interest_rate: RATE_SCALE * rate_percent / 100,
                maximum_upfront_fee: 100 * UNIT,
                batch_manager: None,
                ordering_hint: hint,
            },
        )
    }

    pub fn open_ascending(&self, count: u32) -> soroban_sdk::Vec<u32> {
        let mut ids = soroban_sdk::Vec::new(&self.env);
        let mut previous: Option<u32> = None;
        for index in 0..count {
            let trove = self.open_trove(
                (30 + index as i128) * UNIT,
                1_000 * UNIT,
                2 + index as i128,
                OrderingHint {
                    previous_id: previous,
                    next_id: None,
                },
            );
            previous = Some(trove.id);
            ids.push_back(trove.id);
        }
        ids
    }
}
