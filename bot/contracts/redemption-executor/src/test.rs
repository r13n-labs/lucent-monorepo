use super::*;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};

#[contract]
struct Pool;
#[contractimpl]
impl Pool {
    pub fn init(env: Env, input: Address, output: Address) {
        env.storage().instance().set(&0u32, &(input, output));
    }
    pub fn extra(env: Env, amount: i128) {
        env.storage().instance().set(&1u32, &amount);
    }
    pub fn swap(
        env: Env,
        user: Address,
        _in_idx: u32,
        _out_idx: u32,
        amount: u128,
        minimum: u128,
    ) -> u128 {
        user.require_auth();
        let (input, output): (Address, Address) = env.storage().instance().get(&0u32).unwrap();
        let extra: i128 = env.storage().instance().get(&1u32).unwrap_or(0);
        token::Client::new(&env, &input).transfer(
            &user,
            &env.current_contract_address(),
            &(amount as i128 + extra),
        );
        assert!(amount >= minimum);
        token::Client::new(&env, &output).transfer(
            &env.current_contract_address(),
            &user,
            &(amount as i128),
        );
        amount
    }
}

#[contract]
struct Router;
#[contractimpl]
impl Router {
    pub fn init(env: Env, pool: Address, settlement: Address) {
        env.storage().instance().set(&0u32, &(pool, settlement));
        Self::output(env, 110);
    }
    pub fn output(env: Env, amount: i128) {
        env.storage().instance().set(&1u32, &amount);
    }
    pub fn swap(
        env: Env,
        user: Address,
        tokens: Vec<Address>,
        token_in: Address,
        token_out: Address,
        _hash: BytesN<32>,
        amount: u128,
        minimum: u128,
    ) -> u128 {
        user.require_auth();
        let (pool, _): (Address, Address) = env.storage().instance().get(&0u32).unwrap();
        PoolClient::new(&env, &pool).swap(
            &user,
            &tokens.first_index_of(token_in).unwrap(),
            &tokens.first_index_of(token_out).unwrap(),
            &amount,
            &minimum,
        )
    }
    pub fn swap_chained(
        env: Env,
        user: Address,
        _route: Vec<Hop>,
        token_in: Address,
        amount: u128,
        minimum: u128,
    ) -> u128 {
        user.require_auth();
        let (_, settlement): (Address, Address) = env.storage().instance().get(&0u32).unwrap();
        token::Client::new(&env, &token_in).transfer(
            &user,
            &env.current_contract_address(),
            &(amount as i128),
        );
        let output: i128 = env.storage().instance().get(&1u32).unwrap();
        assert!(output >= minimum as i128);
        token::Client::new(&env, &settlement).transfer(
            &env.current_contract_address(),
            &user,
            &output,
        );
        output as u128
    }
}

#[contract]
struct Registry;
#[contractimpl]
impl Registry {
    pub fn init(env: Env, stable: Address, collateral: Address) {
        env.storage().instance().set(&0u32, &(stable, collateral));
        Self::partial(env, false);
    }
    pub fn partial(env: Env, enabled: bool) {
        env.storage().instance().set(&1u32, &enabled);
    }
    pub fn redeem_collateral(
        env: Env,
        user: Address,
        amount: i128,
        _fee: i128,
        _iterations: u32,
    ) -> RegistryRedemptionResult {
        user.require_auth();
        let (stable, collateral): (Address, Address) = env.storage().instance().get(&0u32).unwrap();
        let partial: bool = env.storage().instance().get(&1u32).unwrap();
        token::Client::new(&env, &stable).transfer(&user, &env.current_contract_address(), &amount);
        if partial {
            token::Client::new(&env, &stable).transfer(&env.current_contract_address(), &user, &1);
        }
        token::Client::new(&env, &collateral).transfer(
            &env.current_contract_address(),
            &user,
            &500,
        );
        RegistryRedemptionResult {
            requested_debt: amount,
            allocated_debt: amount,
            redeemed_debt: amount - i128::from(partial),
            collateral_sent: 500,
            collateral_fee: 2,
            branches_used: 1,
        }
    }
}

struct Fixture {
    env: Env,
    cfg: Config,
    id: Address,
    request: Execution,
}
impl Fixture {
    fn new() -> Self {
        let env = Env::default();
        env.ledger().with_mut(|info| info.timestamp = 1000);
        let admin = Address::generate(&env);
        let settlement = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let stablecoin = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let collateral = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let buy_pool = env.register(Pool, ());
        PoolClient::new(&env, &buy_pool).init(&settlement, &stablecoin);
        let router = env.register(Router, ());
        RouterClient::new(&env, &router).init(&buy_pool, &settlement);
        let registry = env.register(Registry, ());
        RegistryClient::new(&env, &registry).init(&stablecoin, &collateral);
        let cfg = Config {
            owner: Address::generate(&env),
            operator: Address::generate(&env),
            settlement,
            stablecoin,
            collateral,
            registry,
            router,
            buy_pool,
            buy_pool_hash: BytesN::from_array(&env, &[1; 32]),
        };
        let id = env.register(RedemptionExecutor, (&cfg,));
        for (asset, recipient, amount) in [
            (&cfg.settlement, &id, 1000i128),
            (&cfg.stablecoin, &cfg.buy_pool, 10000),
            (&cfg.collateral, &cfg.registry, 10000),
            (&cfg.settlement, &cfg.router, 10000),
            (&cfg.stablecoin, &id, 50),
            (&cfg.collateral, &id, 75),
        ] {
            token::StellarAssetClient::new(&env, asset)
                .mock_auths(&[MockAuth {
                    address: &admin,
                    invoke: &MockAuthInvoke {
                        contract: asset,
                        fn_name: "mint",
                        args: (recipient.clone(), amount).into_val(&env),
                        sub_invokes: &[],
                    },
                }])
                .mint(recipient, &amount);
        }
        let pair = if cfg.collateral < cfg.settlement {
            vec![&env, cfg.collateral.clone(), cfg.settlement.clone()]
        } else {
            vec![&env, cfg.settlement.clone(), cfg.collateral.clone()]
        };
        let request = Execution {
            nonce: 1,
            deadline: 1060,
            settlement_in: 100,
            redemption_amount: 100,
            buy_minimum: 100,
            maximum_excess: 2,
            maximum_fee: RATE_SCALE / 20,
            max_iterations: 1,
            sell_route: vec![
                &env,
                (
                    pair,
                    BytesN::from_array(&env, &[2; 32]),
                    cfg.settlement.clone(),
                ),
            ],
            sell_minimum: 101,
            minimum_profit: 5,
        };
        let fixture = Self {
            env,
            cfg,
            id,
            request,
        };
        fixture.pause(false);
        fixture
    }
    fn pause(&self, value: bool) {
        self.client()
            .mock_auths(&[MockAuth {
                address: &self.cfg.owner,
                invoke: &MockAuthInvoke {
                    contract: &self.id,
                    fn_name: "set_paused",
                    args: (value,).into_val(&self.env),
                    sub_invokes: &[],
                },
            }])
            .set_paused(&value);
    }
    fn client(&self) -> RedemptionExecutorClient<'_> {
        RedemptionExecutorClient::new(&self.env, &self.id)
    }
    fn authorize(&self) {
        self.env.mock_auths(&[MockAuth {
            address: &self.cfg.operator,
            invoke: &MockAuthInvoke {
                contract: &self.id,
                fn_name: "execute",
                args: (self.request.clone(),).into_val(&self.env),
                sub_invokes: &[],
            },
        }]);
    }
    fn balances(&self) -> (i128, i128, i128) {
        (
            token::Client::new(&self.env, &self.cfg.settlement).balance(&self.id),
            token::Client::new(&self.env, &self.cfg.stablecoin).balance(&self.id),
            token::Client::new(&self.env, &self.cfg.collateral).balance(&self.id),
        )
    }
    fn unchanged(&self) {
        assert_eq!(self.balances(), (1000, 50, 75));
        assert_eq!(self.client().nonce(), 0);
    }
}

#[test]
fn complete_cycle_uses_real_nested_auth_and_preserves_existing_inventory() {
    let f = Fixture::new();
    f.authorize();
    let receipt = f.client().execute(&f.request);
    assert_eq!(receipt.profit, 10);
    assert_eq!(receipt.stablecoin_redeemed, 100);
    assert_eq!(f.balances(), (1010, 50, 75));
    assert_eq!(f.client().nonce(), 1);
    f.authorize();
    assert_eq!(f.client().try_execute(&f.request), Err(Ok(Error::Nonce)));
}

#[test]
fn iteration_count_is_caller_chosen_and_authorized() {
    for limit in [101, u32::MAX, 0] {
        let mut f = Fixture::new();
        f.authorize();
        f.request.max_iterations = limit;
        assert!(f.client().try_execute(&f.request).is_err());
        f.unchanged();
        f.authorize();
        assert_eq!(f.client().execute(&f.request).profit, 10);
    }
}

#[test]
fn final_profit_failure_reverts_every_leg_and_nonce() {
    let mut f = Fixture::new();
    f.request.minimum_profit = 11;
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InsufficientProfit))
    );
    f.unchanged();
    assert_eq!(
        token::Client::new(&f.env, &f.cfg.stablecoin).balance(&f.cfg.buy_pool),
        10000
    );
    assert_eq!(
        token::Client::new(&f.env, &f.cfg.collateral).balance(&f.cfg.registry),
        10000
    );
}

#[test]
fn partial_redemption_reverts_the_buy_and_registry_transfers() {
    let f = Fixture::new();
    RegistryClient::new(&f.env, &f.cfg.registry).partial(&true);
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::PartialRedemption))
    );
    f.unchanged();
}

#[test]
fn failed_sale_reverts_redemption() {
    let f = Fixture::new();
    RouterClient::new(&f.env, &f.cfg.router).output(&99);
    f.authorize();
    assert!(f.client().try_execute(&f.request).is_err());
    f.unchanged();
}

#[test]
fn operator_auth_cannot_be_omitted() {
    let f = Fixture::new();
    f.env.mock_auths(&[]);
    assert!(f.client().try_execute(&f.request).is_err());
    f.unchanged();
}

#[test]
fn operator_cannot_withdraw_or_unpause() {
    let f = Fixture::new();
    f.authorize();
    assert!(f.client().try_withdraw(&f.cfg.settlement, &100).is_err());
    assert!(f.client().try_set_paused(&false).is_err());
    f.unchanged();
}

#[test]
fn owner_withdrawal_requires_pause_and_pays_owner() {
    let f = Fixture::new();
    let auth = [MockAuth {
        address: &f.cfg.owner,
        invoke: &MockAuthInvoke {
            contract: &f.id,
            fn_name: "withdraw",
            args: (f.cfg.settlement.clone(), 100i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }];
    assert_eq!(
        f.client()
            .mock_auths(&auth)
            .try_withdraw(&f.cfg.settlement, &100),
        Err(Ok(Error::WithdrawalRequiresPause))
    );
    f.pause(true);
    f.client()
        .mock_auths(&auth)
        .withdraw(&f.cfg.settlement, &100);
    assert_eq!(
        token::Client::new(&f.env, &f.cfg.settlement).balance(&f.cfg.owner),
        100
    );
}

#[test]
fn rejects_paused_expired_future_nonce_and_route() {
    let mut f = Fixture::new();
    f.pause(true);
    f.authorize();
    assert_eq!(f.client().try_execute(&f.request), Err(Ok(Error::Paused)));
    f.pause(false);
    f.request.deadline = 1000;
    f.authorize();
    assert_eq!(f.client().try_execute(&f.request), Err(Ok(Error::Deadline)));
    f.request.deadline = 1121;
    f.authorize();
    assert_eq!(f.client().try_execute(&f.request), Err(Ok(Error::Deadline)));
    f.request.deadline = 1060;
    f.request.nonce = 2;
    f.authorize();
    assert_eq!(f.client().try_execute(&f.request), Err(Ok(Error::Nonce)));
    f.request.nonce = 1;
    f.request.sell_route = vec![&f.env];
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InvalidRoute))
    );
    f.unchanged();
}

#[test]
fn old_stablecoin_cannot_cover_a_buy_shortfall() {
    let mut f = Fixture::new();
    f.request.settlement_in = 99;
    f.authorize();
    assert!(f.client().try_execute(&f.request).is_err());
    f.unchanged();
}

#[test]
fn excess_stablecoin_limit_reverts_the_buy_without_spending_inventory() {
    let mut f = Fixture::new();
    f.request.settlement_in = 102;
    f.request.maximum_excess = 1;
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::BalanceMismatch))
    );
    f.unchanged();
    f.request.maximum_excess = 3;
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InvalidAmount))
    );
    f.unchanged();
    f.request.maximum_excess = 2;
    f.authorize();
    let receipt = f.client().execute(&f.request);
    assert_eq!(receipt.stablecoin_bought, 102);
    assert_eq!(receipt.stablecoin_redeemed, 100);
    assert_eq!(f.balances(), (1008, 52, 75));
}

#[test]
fn checked_profit_addition_and_zero_profit_rejected() {
    let mut f = Fixture::new();
    f.request.minimum_profit = i128::MAX;
    f.authorize();
    assert_eq!(f.client().try_execute(&f.request), Err(Ok(Error::Overflow)));
    f.unchanged();
    f.request.minimum_profit = 0;
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InvalidAmount))
    );
    f.unchanged();
}

#[test]
fn exact_invoker_auth_rejects_a_pool_taking_one_extra_unit() {
    let f = Fixture::new();
    PoolClient::new(&f.env, &f.cfg.buy_pool).extra(&1);
    f.authorize();
    assert!(f.client().try_execute(&f.request).is_err());
    f.unchanged();
}

#[test]
fn rotated_operator_revokes_old_operator_and_allows_new_one() {
    let mut f = Fixture::new();
    let next = Address::generate(&f.env);
    f.client()
        .mock_auths(&[MockAuth {
            address: &f.cfg.owner,
            invoke: &MockAuthInvoke {
                contract: &f.id,
                fn_name: "set_operator",
                args: (next.clone(),).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .set_operator(&next);
    f.authorize();
    assert!(f.client().try_execute(&f.request).is_err());
    f.unchanged();
    f.cfg.operator = next;
    f.authorize();
    assert_eq!(f.client().execute(&f.request).profit, 10);
}

#[test]
fn malformed_repeated_and_unbounded_routes_are_rejected() {
    let mut f = Fixture::new();
    let original = f.request.sell_route.clone();
    let (pair, hash, _) = original.get(0).unwrap();
    f.request.sell_route = vec![
        &f.env,
        (pair.clone(), hash.clone(), f.cfg.collateral.clone()),
    ];
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InvalidRoute))
    );
    let wrong = vec![&f.env, f.cfg.stablecoin.clone(), f.cfg.settlement.clone()];
    f.request.sell_route = vec![&f.env, (wrong, hash, f.cfg.settlement.clone())];
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InvalidRoute))
    );
    f.request.sell_route = original;
    for _ in 0..4 {
        f.request
            .sell_route
            .push_back(f.request.sell_route.get(0).unwrap());
    }
    f.authorize();
    assert_eq!(
        f.client().try_execute(&f.request),
        Err(Ok(Error::InvalidRoute))
    );
    f.unchanged();
}
