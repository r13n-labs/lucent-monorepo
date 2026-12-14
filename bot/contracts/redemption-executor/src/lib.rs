#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype, symbol_short, token, vec,
    Address, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

const RATE_SCALE: i128 = 100_000_000_000_000;
const MAX_DEADLINE_SECONDS: u64 = 120;
const TTL_THRESHOLD: u32 = 17280 * 7;
const TTL_EXTEND: u32 = 17280 * 30;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub operator: Address,
    pub settlement: Address,
    pub stablecoin: Address,
    pub collateral: Address,
    pub registry: Address,
    pub router: Address,
    pub buy_pool: Address,
    pub buy_pool_hash: BytesN<32>,
}

pub type Hop = (Vec<Address>, BytesN<32>, Address);

#[contracttype]
#[derive(Clone, Debug)]
pub struct Execution {
    pub nonce: u64,
    pub deadline: u64,
    pub settlement_in: i128,
    pub redemption_amount: i128,
    pub buy_minimum: i128,
    pub maximum_excess: i128,
    pub maximum_fee: i128,
    pub max_iterations: u32,
    pub sell_route: Vec<Hop>,
    pub sell_minimum: i128,
    pub minimum_profit: i128,
}

// Public ABI of Lucent's registry. No protocol implementation is duplicated here.
#[contracttype]
#[derive(Clone, Debug)]
pub struct RegistryRedemptionResult {
    pub requested_debt: i128,
    pub allocated_debt: i128,
    pub redeemed_debt: i128,
    pub collateral_sent: i128,
    pub collateral_fee: i128,
    pub branches_used: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub nonce: u64,
    pub settlement_spent: i128,
    pub stablecoin_bought: i128,
    pub stablecoin_redeemed: i128,
    pub collateral_received: i128,
    pub collateral_fee: i128,
    pub settlement_received: i128,
    pub profit: i128,
}

#[contractevent(topics = ["cycle"], data_format = "single-value")]
pub struct CycleEvent {
    #[topic]
    pub nonce: u64,
    pub receipt: Receipt,
}
#[contractevent(topics = ["paused"], data_format = "single-value")]
pub struct PauseEvent {
    pub paused: bool,
}
#[contractevent(topics = ["operator"], data_format = "single-value")]
pub struct OperatorEvent {
    pub operator: Address,
}
#[contractevent(topics = ["withdraw"])]
pub struct WithdrawalEvent {
    pub asset: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Paused,
    Nonce,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidConfig = 1,
    Paused = 2,
    InvalidAmount = 3,
    Deadline = 4,
    Nonce = 5,
    InvalidRoute = 6,
    InsufficientFunds = 7,
    BalanceMismatch = 8,
    PartialRedemption = 9,
    InsufficientProfit = 10,
    Overflow = 11,
    WithdrawalRequiresPause = 12,
}

fn add(a: i128, b: i128) -> Result<i128, Error> {
    a.checked_add(b).ok_or(Error::Overflow)
}
fn sub(a: i128, b: i128) -> Result<i128, Error> {
    a.checked_sub(b).ok_or(Error::Overflow)
}
fn touch(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}
fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}
fn balance(env: &Env, asset: &Address) -> i128 {
    token::Client::new(env, asset).balance(&env.current_contract_address())
}
fn invocation(
    env: &Env,
    contract: &Address,
    name: &str,
    args: Vec<Val>,
    children: Vec<InvokerContractAuthEntry>,
) -> InvokerContractAuthEntry {
    InvokerContractAuthEntry::Contract(SubContractInvocation {
        context: ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(env, name),
            args,
        },
        sub_invocations: children,
    })
}
fn transfer_auth(
    env: &Env,
    asset: &Address,
    recipient: &Address,
    amount: i128,
) -> InvokerContractAuthEntry {
    invocation(
        env,
        asset,
        "transfer",
        (env.current_contract_address(), recipient.clone(), amount).into_val(env),
        vec![env],
    )
}

fn validate_route(env: &Env, cfg: &Config, route: &Vec<Hop>) -> Result<(), Error> {
    if route.is_empty() || route.len() > 4 {
        return Err(Error::InvalidRoute);
    }
    let mut current = cfg.collateral.clone();
    let mut visited = vec![env, current.clone()];
    for (pair, _, output) in route.iter() {
        if pair.len() != 2
            || pair.get(0).unwrap() >= pair.get(1).unwrap()
            || !pair.contains(&current)
            || !pair.contains(&output)
            || visited.contains(&output)
            || output == cfg.stablecoin
            || output == env.current_contract_address()
        {
            return Err(Error::InvalidRoute);
        }
        visited.push_back(output.clone());
        current = output;
    }
    if current != cfg.settlement {
        return Err(Error::InvalidRoute);
    }
    Ok(())
}

#[contract]
pub struct RedemptionExecutor;

#[contractimpl]
impl RedemptionExecutor {
    pub fn __constructor(env: Env, cfg: Config) -> Result<(), Error> {
        // Constructor state is installed atomically with deployment; there is no initializer.
        let addresses = vec![
            &env,
            cfg.settlement.clone(),
            cfg.stablecoin.clone(),
            cfg.collateral.clone(),
            cfg.registry.clone(),
            cfg.router.clone(),
            cfg.buy_pool.clone(),
        ];
        for (i, address) in addresses.iter().enumerate() {
            if address == env.current_contract_address()
                || addresses.iter().skip(i + 1).any(|other| other == address)
            {
                return Err(Error::InvalidConfig);
            }
        }
        if cfg.owner == env.current_contract_address()
            || cfg.operator == env.current_contract_address()
        {
            return Err(Error::InvalidConfig);
        }
        env.storage().instance().set(&Key::Config, &cfg);
        env.storage().instance().set(&Key::Paused, &true);
        env.storage().instance().set(&Key::Nonce, &0u64);
        touch(&env);
        Ok(())
    }

    pub fn configuration(env: Env) -> Config {
        config(&env)
    }
    pub fn paused(env: Env) -> bool {
        env.storage().instance().get(&Key::Paused).unwrap()
    }
    pub fn nonce(env: Env) -> u64 {
        env.storage().instance().get(&Key::Nonce).unwrap()
    }

    pub fn set_paused(env: Env, paused: bool) {
        config(&env).owner.require_auth();
        env.storage().instance().set(&Key::Paused, &paused);
        touch(&env);
        PauseEvent { paused }.publish(&env);
    }

    pub fn set_operator(env: Env, operator: Address) -> Result<(), Error> {
        let mut cfg = config(&env);
        cfg.owner.require_auth();
        if operator == env.current_contract_address() {
            return Err(Error::InvalidConfig);
        }
        cfg.operator = operator.clone();
        env.storage().instance().set(&Key::Config, &cfg);
        touch(&env);
        OperatorEvent { operator }.publish(&env);
        Ok(())
    }

    /// Pause first. Only the three supported assets can be withdrawn, always to the owner.
    pub fn withdraw(env: Env, asset: Address, amount: i128) -> Result<(), Error> {
        let cfg = config(&env);
        cfg.owner.require_auth();
        if !Self::paused(env.clone()) {
            return Err(Error::WithdrawalRequiresPause);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if asset != cfg.settlement && asset != cfg.stablecoin && asset != cfg.collateral {
            return Err(Error::InvalidConfig);
        }
        token::Client::new(&env, &asset).transfer(
            &env.current_contract_address(),
            &cfg.owner,
            &amount,
        );
        touch(&env);
        WithdrawalEvent { asset, amount }.publish(&env);
        Ok(())
    }

    pub fn execute(env: Env, request: Execution) -> Result<Receipt, Error> {
        let cfg = config(&env);
        cfg.operator.require_auth();
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        let now = env.ledger().timestamp();
        if request.deadline <= now
            || request.deadline
                > now
                    .checked_add(MAX_DEADLINE_SECONDS)
                    .ok_or(Error::Overflow)?
        {
            return Err(Error::Deadline);
        }
        let next_nonce = Self::nonce(env.clone())
            .checked_add(1)
            .ok_or(Error::Overflow)?;
        if request.nonce != next_nonce {
            return Err(Error::Nonce);
        }
        if request.settlement_in <= 0
            || request.redemption_amount <= 0
            || request.buy_minimum < request.redemption_amount
            || request.maximum_excess < 0
            || request.maximum_excess > request.redemption_amount / 50
            || request.maximum_fee < 0
            || request.maximum_fee > RATE_SCALE
            || request.sell_minimum <= 0
            || request.minimum_profit <= 0
        {
            return Err(Error::InvalidAmount);
        }
        validate_route(&env, &cfg, &request.sell_route)?;
        let usdc_before = balance(&env, &cfg.settlement);
        let stable_before = balance(&env, &cfg.stablecoin);
        let collateral_before = balance(&env, &cfg.collateral);
        if usdc_before < request.settlement_in {
            return Err(Error::InsufficientFunds);
        }
        let target = add(usdc_before, request.minimum_profit)?;
        let me = env.current_contract_address();

        let (pair, in_index, out_index) = if cfg.settlement < cfg.stablecoin {
            (
                vec![&env, cfg.settlement.clone(), cfg.stablecoin.clone()],
                0u32,
                1u32,
            )
        } else {
            (
                vec![&env, cfg.stablecoin.clone(), cfg.settlement.clone()],
                1u32,
                0u32,
            )
        };
        // Router authorization is implicit for its direct invoker. The deeper pool call
        // and its token transfer need exactly scoped invoker authorizations.
        env.authorize_as_current_contract(vec![
            &env,
            invocation(
                &env,
                &cfg.buy_pool,
                "swap",
                (
                    me.clone(),
                    in_index,
                    out_index,
                    request.settlement_in as u128,
                    request.buy_minimum as u128,
                )
                    .into_val(&env),
                vec![
                    &env,
                    transfer_auth(&env, &cfg.settlement, &cfg.buy_pool, request.settlement_in),
                ],
            ),
        ]);
        let bought: u128 = env.invoke_contract(
            &cfg.router,
            &symbol_short!("swap"),
            (
                me.clone(),
                pair,
                cfg.settlement.clone(),
                cfg.stablecoin.clone(),
                cfg.buy_pool_hash.clone(),
                request.settlement_in as u128,
                request.buy_minimum as u128,
            )
                .into_val(&env),
        );
        let bought_delta = sub(balance(&env, &cfg.stablecoin), stable_before)?;
        if bought_delta < request.buy_minimum
            || bought != bought_delta as u128
            || bought_delta > add(request.redemption_amount, request.maximum_excess)?
            || balance(&env, &cfg.settlement) != sub(usdc_before, request.settlement_in)?
            || balance(&env, &cfg.collateral) != collateral_before
        {
            return Err(Error::BalanceMismatch);
        }

        env.authorize_as_current_contract(vec![
            &env,
            transfer_auth(
                &env,
                &cfg.stablecoin,
                &cfg.registry,
                request.redemption_amount,
            ),
        ]);
        let redeemed: RegistryRedemptionResult = env.invoke_contract(
            &cfg.registry,
            &Symbol::new(&env, "redeem_collateral"),
            (
                me.clone(),
                request.redemption_amount,
                request.maximum_fee,
                request.max_iterations,
            )
                .into_val(&env),
        );
        if redeemed.requested_debt != request.redemption_amount
            || redeemed.redeemed_debt != request.redemption_amount
        {
            return Err(Error::PartialRedemption);
        }
        let collateral_delta = sub(balance(&env, &cfg.collateral), collateral_before)?;
        if collateral_delta <= 0
            || collateral_delta != redeemed.collateral_sent
            || balance(&env, &cfg.stablecoin)
                != sub(add(stable_before, bought_delta)?, request.redemption_amount)?
            || balance(&env, &cfg.settlement) != sub(usdc_before, request.settlement_in)?
        {
            return Err(Error::BalanceMismatch);
        }

        env.authorize_as_current_contract(vec![
            &env,
            transfer_auth(&env, &cfg.collateral, &cfg.router, collateral_delta),
        ]);
        let sold: u128 = env.invoke_contract(
            &cfg.router,
            &Symbol::new(&env, "swap_chained"),
            (
                me,
                request.sell_route,
                cfg.collateral.clone(),
                collateral_delta as u128,
                request.sell_minimum as u128,
            )
                .into_val(&env),
        );
        let usdc_after = balance(&env, &cfg.settlement);
        let received = sub(usdc_after, sub(usdc_before, request.settlement_in)?)?;
        if received < request.sell_minimum
            || sold != received as u128
            || balance(&env, &cfg.collateral) != collateral_before
            || balance(&env, &cfg.stablecoin)
                != sub(add(stable_before, bought_delta)?, request.redemption_amount)?
        {
            return Err(Error::BalanceMismatch);
        }
        if usdc_after < target {
            return Err(Error::InsufficientProfit);
        }
        let receipt = Receipt {
            nonce: next_nonce,
            settlement_spent: request.settlement_in,
            stablecoin_bought: bought_delta,
            stablecoin_redeemed: request.redemption_amount,
            collateral_received: collateral_delta,
            collateral_fee: redeemed.collateral_fee,
            settlement_received: received,
            profit: sub(usdc_after, usdc_before)?,
        };
        env.storage().instance().set(&Key::Nonce, &next_nonce);
        touch(&env);
        CycleEvent {
            nonce: next_nonce,
            receipt: receipt.clone(),
        }
        .publish(&env);
        Ok(receipt)
    }
}

#[cfg(test)]
mod test;
