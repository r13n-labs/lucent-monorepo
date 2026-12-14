#![no_std]

use protocol_shared::{
    branch::BranchManagerClient,
    pools::ActivePoolClient,
    stablecoin::{authorize_sac_burn_from_current_contract, StarUsdControllerClient},
    troves::RATE_SCALE,
    upgradeable::{self, PendingUpgrade, UpgradeError},
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token::TokenClient, Address, BytesN, Env, Executable, MuxedAddress, U256,
};

const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
const SCALE_FACTOR: i128 = 10_000_000;
const MAX_SCALE_SPAN: u64 = 8;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
const PERSISTENT_TTL_THRESHOLD: u32 = 2_592_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roles {
    pub active_pool: Address,
    pub trove_manager: Address,
    pub star_usd_controller: Address,
    pub branch_manager: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositSnapshot {
    pub initial_deposit: i128,
    pub product: i128,
    pub collateral_sum: i128,
    pub yield_sum: i128,
    pub scale: u64,
    pub stashed_collateral: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositorState {
    pub compounded_deposit: i128,
    pub collateral_gain: i128,
    pub yield_gain: i128,
    pub stashed_collateral: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Collateral,
    StarUsd,
    Roles,
    StorageVersion,
    TotalDeposits,
    Product,
    CurrentScale,
    YieldOwed,
    YieldPending,
    CollateralBalance,
    LastCollateralError,
    LastYieldError,
    CollateralSum(u64),
    YieldSum(u64),
    Deposit(Address),
    MinimumReserve,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    InvalidAsset = 3,
    NotAdmin = 4,
    RolesAlreadyBound = 5,
    RolesNotBound = 6,
    InvalidRole = 7,
    InvalidRoleConfiguration = 8,
    UnauthorizedOperator = 9,
    InvalidAmount = 10,
    NoDeposit = 11,
    NoCollateralGain = 12,
    ArithmeticOverflow = 13,
    InvalidProductState = 14,
    InsufficientDeposits = 15,
    MinimumDepositReserve = 16,
    BalanceInvariantViolation = 17,
    NoPendingUpgrade = 18,
    InvalidUpgradeWasmHash = 19,
    UpgradeTimelockNotElapsed = 20,
    UpgradeArithmeticOverflow = 21,
    InvalidAdminRegistry = 22,
}

#[contractevent(topics = ["stability_pool", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub collateral: Address,
    pub star_usd: Address,
    pub admin: Address,
}

#[contractevent(topics = ["stability_pool", "roles_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RolesBound {
    pub roles: Roles,
}

#[contractevent(topics = ["stability_pool", "deposit"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositChanged {
    #[topic]
    pub depositor: Address,
    pub deposit: i128,
    pub collateral_paid: i128,
    pub yield_paid: i128,
}

#[contractevent(topics = ["stability_pool", "offset"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OffsetApplied {
    pub debt: i128,
    pub collateral: i128,
    pub total_deposits: i128,
    pub product: i128,
    pub scale: u64,
}

#[contractevent(topics = ["stability_pool", "collateral_claimed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollateralClaimed {
    #[topic]
    pub depositor: Address,
    pub amount: i128,
}

#[contract]
pub struct StabilityPool;

fn instance_get<T>(env: &Env, key: &DataKey) -> Result<T, Error>
where
    T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>,
{
    env.storage()
        .instance()
        .get(key)
        .ok_or(Error::NotInitialized)
}

fn instance_set<T>(env: &Env, key: &DataKey, value: &T)
where
    T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    env.storage().instance().set(key, value);
}

fn roles(env: &Env) -> Result<Roles, Error> {
    instance_get(env, &DataKey::Roles).map_err(|_| Error::RolesNotBound)
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

fn extend_persistent(env: &Env, key: &DataKey) {
    env.storage().persistent().extend_ttl(
        key,
        PERSISTENT_TTL_THRESHOLD.min(env.storage().max_ttl()),
        env.storage().max_ttl(),
    );
}

fn require_admin(env: &Env, address: &Address) -> Result<(), Error> {
    if protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)? != *address
    {
        return Err(Error::NotAdmin);
    }
    address.require_auth();
    Ok(())
}

fn require_role(address: &Address, expected: Address) -> Result<(), Error> {
    if *address != expected {
        return Err(Error::UnauthorizedOperator);
    }
    address.require_auth();
    Ok(())
}

fn require_offset_role(address: &Address, value: &Roles) -> Result<(), Error> {
    if *address != value.trove_manager && *address != value.branch_manager {
        return Err(Error::UnauthorizedOperator);
    }
    address.require_auth();
    Ok(())
}

fn to_i128(value: &U256) -> Result<i128, Error> {
    let value = value.to_u128().ok_or(Error::ArithmeticOverflow)?;
    i128::try_from(value).map_err(|_| Error::ArithmeticOverflow)
}

fn mul_div(env: &Env, a: i128, b: i128, denominator: i128) -> Result<i128, Error> {
    if a < 0 || b < 0 || denominator <= 0 {
        return Err(Error::InvalidAmount);
    }
    to_i128(
        &U256::from_u128(env, a as u128)
            .mul(&U256::from_u128(env, b as u128))
            .div(&U256::from_u128(env, denominator as u128)),
    )
}

fn marginal_with_carry(
    env: &Env,
    amount: i128,
    product: i128,
    denominator: i128,
    carry: i128,
) -> Result<(i128, i128), Error> {
    if amount < 0 || product <= 0 || denominator <= 0 || carry < 0 {
        return Err(Error::InvalidProductState);
    }
    let numerator = U256::from_u128(env, amount as u128)
        .mul(&U256::from_u128(env, product as u128))
        .add(&U256::from_u128(env, carry as u128));
    let divisor = U256::from_u128(env, denominator as u128);
    Ok((
        to_i128(&numerator.div(&divisor))?,
        to_i128(&numerator.rem_euclid(&divisor))?,
    ))
}

fn scale_down(env: &Env, value: i128, scale_delta: u64) -> Result<i128, Error> {
    if value < 0 || scale_delta > MAX_SCALE_SPAN {
        return Err(Error::InvalidProductState);
    }
    let factor = U256::from_u128(env, SCALE_FACTOR as u128);
    let mut divisor = U256::from_u32(env, 1);
    for _ in 0..scale_delta {
        divisor = divisor.mul(&factor);
    }
    to_i128(&U256::from_u128(env, value as u128).div(&divisor))
}

fn sum(env: &Env, key: DataKey) -> i128 {
    let value = env.storage().persistent().get(&key).unwrap_or(0);
    if env.storage().persistent().has(&key) {
        extend_persistent(env, &key);
    }
    value
}

fn set_sum(env: &Env, key: DataKey, value: i128) {
    env.storage().persistent().set(&key, &value);
    extend_persistent(env, &key);
}

fn deposit(env: &Env, depositor: &Address) -> DepositSnapshot {
    let key = DataKey::Deposit(depositor.clone());
    let value = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or(DepositSnapshot {
            initial_deposit: 0,
            product: RATE_SCALE,
            collateral_sum: 0,
            yield_sum: 0,
            scale: instance_get(env, &DataKey::CurrentScale).unwrap_or(0),
            stashed_collateral: 0,
        });
    if env.storage().persistent().has(&key) {
        extend_persistent(env, &key);
    }
    value
}

fn set_deposit(env: &Env, depositor: &Address, value: &DepositSnapshot) {
    let key = DataKey::Deposit(depositor.clone());
    env.storage().persistent().set(&key, value);
    extend_persistent(env, &key);
}

fn normalized_gain(
    env: &Env,
    snapshot_scale: u64,
    snapshot_sum: i128,
    collateral: bool,
) -> Result<i128, Error> {
    let current_scale: u64 = instance_get(env, &DataKey::CurrentScale)?;
    let mut normalized = sum(
        env,
        if collateral {
            DataKey::CollateralSum(snapshot_scale)
        } else {
            DataKey::YieldSum(snapshot_scale)
        },
    )
    .checked_sub(snapshot_sum)
    .ok_or(Error::InvalidProductState)?;
    let span = current_scale
        .checked_sub(snapshot_scale)
        .ok_or(Error::InvalidProductState)?
        .min(MAX_SCALE_SPAN);
    for offset in 1..=span {
        let later = sum(
            env,
            if collateral {
                DataKey::CollateralSum(snapshot_scale + offset)
            } else {
                DataKey::YieldSum(snapshot_scale + offset)
            },
        );
        let scaled_later = scale_down(env, later, offset)?;
        normalized = normalized
            .checked_add(scaled_later)
            .ok_or(Error::ArithmeticOverflow)?;
    }
    Ok(normalized)
}

fn depositor_state(env: &Env, depositor: &Address) -> Result<DepositorState, Error> {
    let snapshot = deposit(env, depositor);
    if snapshot.initial_deposit == 0 {
        return Ok(DepositorState {
            compounded_deposit: 0,
            collateral_gain: 0,
            yield_gain: 0,
            stashed_collateral: snapshot.stashed_collateral,
        });
    }
    if snapshot.product <= 0 {
        return Err(Error::InvalidProductState);
    }
    let current_scale: u64 = instance_get(env, &DataKey::CurrentScale)?;
    let scale_delta = current_scale
        .checked_sub(snapshot.scale)
        .ok_or(Error::InvalidProductState)?;
    let mut compounded = if scale_delta > MAX_SCALE_SPAN {
        0
    } else {
        mul_div(
            env,
            snapshot.initial_deposit,
            instance_get(env, &DataKey::Product)?,
            snapshot.product,
        )?
    };
    for _ in 0..scale_delta.min(MAX_SCALE_SPAN) {
        compounded /= SCALE_FACTOR;
    }
    let collateral_gain = mul_div(
        env,
        snapshot.initial_deposit,
        normalized_gain(env, snapshot.scale, snapshot.collateral_sum, true)?,
        snapshot.product,
    )?
    .min(instance_get(env, &DataKey::CollateralBalance)?);
    let yield_gain = mul_div(
        env,
        snapshot.initial_deposit,
        normalized_gain(env, snapshot.scale, snapshot.yield_sum, false)?,
        snapshot.product,
    )?
    .min(instance_get(env, &DataKey::YieldOwed)?);
    Ok(DepositorState {
        compounded_deposit: compounded,
        collateral_gain,
        yield_gain,
        stashed_collateral: snapshot.stashed_collateral,
    })
}

fn snapshot_now(
    env: &Env,
    depositor: &Address,
    amount: i128,
    stashed_collateral: i128,
) -> Result<(), Error> {
    let scale: u64 = instance_get(env, &DataKey::CurrentScale)?;
    set_deposit(
        env,
        depositor,
        &DepositSnapshot {
            initial_deposit: amount,
            product: instance_get(env, &DataKey::Product)?,
            collateral_sum: sum(env, DataKey::CollateralSum(scale)),
            yield_sum: sum(env, DataKey::YieldSum(scale)),
            scale,
            stashed_collateral,
        },
    );
    Ok(())
}

fn distribute_yield(env: &Env, new_yield: i128) -> Result<(), Error> {
    let pending = instance_get::<i128>(env, &DataKey::YieldPending)?
        .checked_add(new_yield)
        .ok_or(Error::ArithmeticOverflow)?;
    if pending == 0 {
        return Ok(());
    }
    let total: i128 = instance_get(env, &DataKey::TotalDeposits)?;
    let minimum: i128 = instance_get(env, &DataKey::MinimumReserve)?;
    if total < minimum || total == 0 {
        instance_set(env, &DataKey::YieldPending, &pending);
        return Ok(());
    }
    let product = instance_get(env, &DataKey::Product)?;
    let (marginal, carry) = marginal_with_carry(
        env,
        pending,
        product,
        total,
        instance_get(env, &DataKey::LastYieldError)?,
    )?;
    let scale: u64 = instance_get(env, &DataKey::CurrentScale)?;
    set_sum(
        env,
        DataKey::YieldSum(scale),
        sum(env, DataKey::YieldSum(scale))
            .checked_add(marginal)
            .ok_or(Error::ArithmeticOverflow)?,
    );
    instance_set(env, &DataKey::LastYieldError, &carry);
    instance_set(env, &DataKey::YieldPending, &0_i128);
    instance_set(
        env,
        &DataKey::YieldOwed,
        &instance_get::<i128>(env, &DataKey::YieldOwed)?
            .checked_add(pending)
            .ok_or(Error::ArithmeticOverflow)?,
    );
    Ok(())
}

/// Checkpoints ActivePool interest before a depositor snapshot or the total
/// deposits change. ActivePool mints and returns this pool's exact share
/// without calling back into this contract, avoiding forbidden Soroban
/// contract re-entry.
fn checkpoint_aggregate_interest(env: &Env, value: &Roles) -> Result<(), Error> {
    let stability_pool_yield = ActivePoolClient::new(env, &value.active_pool)
        .mint_agg_interest_for_sp(&env.current_contract_address());
    distribute_yield(env, stability_pool_yield)
}

fn pay(env: &Env, depositor: &Address, collateral: i128, star_usd: i128) -> Result<(), Error> {
    if collateral > 0 {
        TokenClient::new(env, &instance_get(env, &DataKey::Collateral)?).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(depositor.clone()),
            &collateral,
        );
        let balance = instance_get::<i128>(env, &DataKey::CollateralBalance)?
            .checked_sub(collateral)
            .ok_or(Error::ArithmeticOverflow)?;
        instance_set(env, &DataKey::CollateralBalance, &balance);
    }
    if star_usd > 0 {
        TokenClient::new(env, &instance_get(env, &DataKey::StarUsd)?).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(depositor.clone()),
            &star_usd,
        );
    }
    Ok(())
}

#[contractimpl]
impl StabilityPool {
    pub fn __constructor(
        env: Env,
        admin_registry: Address,
        collateral: Address,
        star_usd: Address,
    ) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !matches!(
            admin.executable(),
            Some(Executable::Account) | Some(Executable::Wasm(_))
        ) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(collateral.executable(), Some(Executable::StellarAsset))
            || !matches!(star_usd.executable(), Some(Executable::StellarAsset))
            || collateral == star_usd
        {
            panic_with_error!(&env, Error::InvalidAsset);
        }
        instance_set(&env, &DataKey::Collateral, &collateral);
        instance_set(&env, &DataKey::StarUsd, &star_usd);
        instance_set(&env, &DataKey::StorageVersion, &STORAGE_VERSION);
        instance_set(&env, &DataKey::TotalDeposits, &0_i128);
        instance_set(&env, &DataKey::Product, &RATE_SCALE);
        instance_set(&env, &DataKey::CurrentScale, &0_u64);
        instance_set(&env, &DataKey::YieldOwed, &0_i128);
        instance_set(&env, &DataKey::YieldPending, &0_i128);
        instance_set(&env, &DataKey::CollateralBalance, &0_i128);
        instance_set(&env, &DataKey::LastCollateralError, &0_i128);
        instance_set(&env, &DataKey::LastYieldError, &0_i128);
        Initialized {
            collateral,
            star_usd,
            admin,
        }
        .publish(&env);
        extend_instance(&env);
    }

    pub fn bind_roles(env: Env, admin: Address, value: Roles) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if env.storage().instance().has(&DataKey::Roles) {
            return Err(Error::RolesAlreadyBound);
        }
        let addresses = [
            &value.active_pool,
            &value.trove_manager,
            &value.star_usd_controller,
            &value.branch_manager,
        ];
        for (index, address) in addresses.iter().enumerate() {
            if !matches!(address.executable(), Some(Executable::Wasm(_)))
                || **address == env.current_contract_address()
            {
                return Err(Error::InvalidRole);
            }
            if addresses
                .iter()
                .skip(index + 1)
                .any(|other| *address == *other)
            {
                return Err(Error::InvalidRoleConfiguration);
            }
        }
        if !matches!(
            ActivePoolClient::new(&env, &value.active_pool).try_collateral_sac(),
            Ok(Ok(address)) if address == instance_get(&env, &DataKey::Collateral)?
        ) || !matches!(
            StarUsdControllerClient::new(&env, &value.star_usd_controller).try_sac(),
            Ok(Ok(address)) if address == instance_get(&env, &DataKey::StarUsd)?
        ) {
            return Err(Error::InvalidRoleConfiguration);
        }
        let minimum_reserve = BranchManagerClient::new(&env, &value.branch_manager)
            .risk_parameters()
            .minimum_stability_pool_balance;
        if minimum_reserve <= 0 {
            return Err(Error::InvalidRoleConfiguration);
        }
        instance_set(&env, &DataKey::Roles, &value);
        instance_set(&env, &DataKey::MinimumReserve, &minimum_reserve);
        RolesBound { roles: value }.publish(&env);
        extend_instance(&env);
        Ok(())
    }

    pub fn collateral(env: Env) -> Result<Address, Error> {
        instance_get(&env, &DataKey::Collateral)
    }

    pub fn star_usd(env: Env) -> Result<Address, Error> {
        instance_get(&env, &DataKey::StarUsd)
    }

    pub fn branch_manager(env: Env) -> Result<Address, Error> {
        Ok(roles(&env)?.branch_manager)
    }

    pub fn matches_components(
        env: Env,
        active_pool: Address,
        trove_manager: Address,
        star_usd_controller: Address,
        branch_manager: Address,
    ) -> Result<bool, Error> {
        let value = roles(&env)?;
        Ok(value.active_pool == active_pool
            && value.trove_manager == trove_manager
            && value.star_usd_controller == star_usd_controller
            && value.branch_manager == branch_manager)
    }

    pub fn minimum_reserve(env: Env) -> Result<i128, Error> {
        instance_get(&env, &DataKey::MinimumReserve)
    }

    pub fn set_minimum_reserve(env: Env, operator: Address, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let value = roles(&env)?;
        require_role(&operator, value.branch_manager)?;
        instance_set(&env, &DataKey::MinimumReserve, &amount);
        extend_instance(&env);
        Ok(())
    }

    pub fn provide(env: Env, depositor: Address, amount: i128, claim: bool) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        depositor.require_auth();
        let value = roles(&env)?;
        checkpoint_aggregate_interest(&env, &value)?;
        let state = depositor_state(&env, &depositor)?;
        let yield_paid = if claim { state.yield_gain } else { 0 };
        let kept_yield = state.yield_gain - yield_paid;
        let collateral_paid = if claim {
            state
                .collateral_gain
                .checked_add(state.stashed_collateral)
                .ok_or(Error::ArithmeticOverflow)?
        } else {
            0
        };
        let stashed = if claim {
            0
        } else {
            state
                .stashed_collateral
                .checked_add(state.collateral_gain)
                .ok_or(Error::ArithmeticOverflow)?
        };
        let new_deposit = state
            .compounded_deposit
            .checked_add(amount)
            .and_then(|value| value.checked_add(kept_yield))
            .ok_or(Error::ArithmeticOverflow)?;
        snapshot_now(&env, &depositor, new_deposit, stashed)?;
        let total = instance_get::<i128>(&env, &DataKey::TotalDeposits)?
            .checked_add(amount)
            .and_then(|value| value.checked_add(kept_yield))
            .ok_or(Error::ArithmeticOverflow)?;
        instance_set(&env, &DataKey::TotalDeposits, &total);
        instance_set(
            &env,
            &DataKey::YieldOwed,
            &instance_get::<i128>(&env, &DataKey::YieldOwed)?
                .checked_sub(state.yield_gain)
                .ok_or(Error::ArithmeticOverflow)?,
        );
        TokenClient::new(&env, &instance_get(&env, &DataKey::StarUsd)?).transfer(
            &depositor,
            MuxedAddress::from(env.current_contract_address()),
            &amount,
        );
        pay(&env, &depositor, collateral_paid, yield_paid)?;
        distribute_yield(&env, 0)?;
        DepositChanged {
            depositor,
            deposit: new_deposit,
            collateral_paid,
            yield_paid,
        }
        .publish(&env);
        extend_instance(&env);
        Ok(())
    }

    pub fn withdraw(
        env: Env,
        depositor: Address,
        requested_amount: i128,
        claim: bool,
    ) -> Result<i128, Error> {
        if requested_amount < 0 {
            return Err(Error::InvalidAmount);
        }
        depositor.require_auth();
        let value = roles(&env)?;
        let snapshot = deposit(&env, &depositor);
        if snapshot.initial_deposit == 0 {
            return Err(Error::NoDeposit);
        }
        checkpoint_aggregate_interest(&env, &value)?;
        let state = depositor_state(&env, &depositor)?;
        let withdrawn = requested_amount.min(state.compounded_deposit);
        let yield_paid = if claim { state.yield_gain } else { 0 };
        let kept_yield = state.yield_gain - yield_paid;
        let collateral_paid = if claim {
            state
                .collateral_gain
                .checked_add(state.stashed_collateral)
                .ok_or(Error::ArithmeticOverflow)?
        } else {
            0
        };
        let stashed = if claim {
            0
        } else {
            state
                .stashed_collateral
                .checked_add(state.collateral_gain)
                .ok_or(Error::ArithmeticOverflow)?
        };
        let new_deposit = state
            .compounded_deposit
            .checked_sub(withdrawn)
            .and_then(|value| value.checked_add(kept_yield))
            .ok_or(Error::ArithmeticOverflow)?;
        let total = instance_get::<i128>(&env, &DataKey::TotalDeposits)?
            .checked_sub(withdrawn)
            .and_then(|value| value.checked_add(kept_yield))
            .ok_or(Error::ArithmeticOverflow)?;
        // The reserve is protected from liquidation offsets, not from its
        // depositor. Users must always be able to withdraw their full
        // compounded deposit; otherwise the last reserve would be locked.
        snapshot_now(&env, &depositor, new_deposit, stashed)?;
        instance_set(&env, &DataKey::TotalDeposits, &total);
        instance_set(
            &env,
            &DataKey::YieldOwed,
            &instance_get::<i128>(&env, &DataKey::YieldOwed)?
                .checked_sub(state.yield_gain)
                .ok_or(Error::ArithmeticOverflow)?,
        );
        pay(
            &env,
            &depositor,
            collateral_paid,
            withdrawn
                .checked_add(yield_paid)
                .ok_or(Error::ArithmeticOverflow)?,
        )?;
        DepositChanged {
            depositor,
            deposit: new_deposit,
            collateral_paid,
            yield_paid,
        }
        .publish(&env);
        extend_instance(&env);
        Ok(withdrawn)
    }

    pub fn claim_collateral(env: Env, depositor: Address) -> Result<i128, Error> {
        depositor.require_auth();
        let snapshot = deposit(&env, &depositor);
        if snapshot.initial_deposit != 0 {
            return Err(Error::InvalidAmount);
        }
        if snapshot.stashed_collateral <= 0 {
            return Err(Error::NoCollateralGain);
        }
        snapshot_now(&env, &depositor, 0, 0)?;
        pay(&env, &depositor, snapshot.stashed_collateral, 0)?;
        CollateralClaimed {
            depositor,
            amount: snapshot.stashed_collateral,
        }
        .publish(&env);
        extend_instance(&env);
        Ok(snapshot.stashed_collateral)
    }

    pub fn trigger_yield(env: Env, operator: Address, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        require_role(&operator, roles(&env)?.active_pool)?;
        distribute_yield(&env, amount)?;
        extend_instance(&env);
        Ok(())
    }

    pub fn offset(env: Env, operator: Address, debt: i128, collateral: i128) -> Result<(), Error> {
        if debt <= 0 || collateral < 0 {
            return Err(Error::InvalidAmount);
        }
        let value = roles(&env)?;
        require_offset_role(&operator, &value)?;
        let total: i128 = instance_get(&env, &DataKey::TotalDeposits)?;
        let minimum: i128 = instance_get(&env, &DataKey::MinimumReserve)?;
        let remaining = total.checked_sub(debt).ok_or(Error::InsufficientDeposits)?;
        if remaining < minimum || total <= 0 {
            return Err(Error::MinimumDepositReserve);
        }
        let product: i128 = instance_get(&env, &DataKey::Product)?;
        if collateral > 0 {
            let (marginal, carry) = marginal_with_carry(
                &env,
                collateral,
                product,
                total,
                instance_get(&env, &DataKey::LastCollateralError)?,
            )?;
            let scale: u64 = instance_get(&env, &DataKey::CurrentScale)?;
            set_sum(
                &env,
                DataKey::CollateralSum(scale),
                sum(&env, DataKey::CollateralSum(scale))
                    .checked_add(marginal)
                    .ok_or(Error::ArithmeticOverflow)?,
            );
            instance_set(&env, &DataKey::LastCollateralError, &carry);
        }

        let numerator =
            U256::from_u128(&env, product as u128).mul(&U256::from_u128(&env, remaining as u128));
        let divisor = U256::from_u128(&env, total as u128);
        let mut scaled_numerator = numerator;
        let mut new_product = to_i128(&scaled_numerator.div(&divisor))?;
        let mut scale: u64 = instance_get(&env, &DataKey::CurrentScale)?;
        let mut scale_changes = 0_u64;
        while new_product < RATE_SCALE / SCALE_FACTOR {
            if scale_changes >= MAX_SCALE_SPAN {
                return Err(Error::InvalidProductState);
            }
            scaled_numerator = scaled_numerator.mul(&U256::from_u128(&env, SCALE_FACTOR as u128));
            new_product = to_i128(&scaled_numerator.div(&divisor))?;
            scale = scale.checked_add(1).ok_or(Error::ArithmeticOverflow)?;
            scale_changes += 1;
        }
        if new_product <= 0 {
            return Err(Error::InvalidProductState);
        }
        instance_set(&env, &DataKey::Product, &new_product);
        instance_set(&env, &DataKey::CurrentScale, &scale);
        instance_set(&env, &DataKey::TotalDeposits, &remaining);
        authorize_sac_burn_from_current_contract(
            &env,
            &instance_get(&env, &DataKey::StarUsd)?,
            debt,
        );
        StarUsdControllerClient::new(&env, &value.star_usd_controller).burn(
            &env.current_contract_address(),
            &env.current_contract_address(),
            &debt,
        );
        if collateral > 0 {
            ActivePoolClient::new(&env, &value.active_pool).withdraw(
                &env.current_contract_address(),
                &env.current_contract_address(),
                &collateral,
            );
            instance_set(
                &env,
                &DataKey::CollateralBalance,
                &instance_get::<i128>(&env, &DataKey::CollateralBalance)?
                    .checked_add(collateral)
                    .ok_or(Error::ArithmeticOverflow)?,
            );
        }
        OffsetApplied {
            debt,
            collateral,
            total_deposits: remaining,
            product: new_product,
            scale,
        }
        .publish(&env);
        extend_instance(&env);
        Ok(())
    }

    pub fn total_deposits(env: Env) -> Result<i128, Error> {
        instance_get(&env, &DataKey::TotalDeposits)
    }

    pub fn depositor(env: Env, account: Address) -> Result<DepositorState, Error> {
        depositor_state(&env, &account)
    }

    pub fn collateral_balance(env: Env) -> Result<i128, Error> {
        instance_get(&env, &DataKey::CollateralBalance)
    }

    pub fn yield_owed(env: Env) -> Result<i128, Error> {
        instance_get(&env, &DataKey::YieldOwed)
    }

    pub fn yield_pending(env: Env) -> Result<i128, Error> {
        instance_get(&env, &DataKey::YieldPending)
    }

    pub fn product(env: Env) -> Result<i128, Error> {
        instance_get(&env, &DataKey::Product)
    }

    pub fn current_scale(env: Env) -> Result<u64, Error> {
        instance_get(&env, &DataKey::CurrentScale)
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        instance_get(&env, &DataKey::StorageVersion)
    }

    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
    }

    /// Permissionless keeper entrypoint for a depositor snapshot and every
    /// existing reward-sum entry needed to calculate that depositor's gains.
    pub fn extend_depositor_ttl(env: Env, account: Address) -> Result<(), Error> {
        let snapshot = deposit(&env, &account);
        if snapshot.initial_deposit <= 0 && snapshot.stashed_collateral <= 0 {
            return Err(Error::NoDeposit);
        }
        if snapshot.initial_deposit > 0 {
            depositor_state(&env, &account)?;
        }
        extend_instance(&env);
        Ok(())
    }

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::execute_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        upgradeable::pending_upgrade(&env)
    }
}

impl From<UpgradeError> for Error {
    fn from(error: UpgradeError) -> Self {
        match error {
            UpgradeError::NoPendingUpgrade => Self::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Self::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Self::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Self::UpgradeArithmeticOverflow,
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{storage::Persistent as _, Address as _, Deployer as _, Ledger};

    fn register_pool(env: &Env) -> Address {
        env.mock_all_auths();
        let admin = env
            .register_stellar_asset_contract_v2(Address::generate(env))
            .issuer()
            .address();
        let collateral = env
            .register_stellar_asset_contract_v2(Address::generate(env))
            .address();
        let star_usd = env
            .register_stellar_asset_contract_v2(Address::generate(env))
            .address();
        let pool = env.register(
            StabilityPool,
            (
                &protocol_shared::testutils::admin_registry(env, &admin),
                &collateral,
                &star_usd,
            ),
        );
        env.set_auths(&[]);
        pool
    }

    fn persistent_ttl(env: &Env, pool: &Address, key: &DataKey) -> u32 {
        env.as_contract(pool, || env.storage().persistent().get_ttl(key))
    }

    fn persistent_has(env: &Env, pool: &Address, key: &DataKey) -> bool {
        env.as_contract(pool, || env.storage().persistent().has(key))
    }

    #[test]
    fn scale_down_supports_the_full_reviewed_span_without_i128_overflow() {
        let env = Env::default();
        assert_eq!(scale_down(&env, i128::MAX, 0), Ok(i128::MAX));
        assert!(scale_down(&env, i128::MAX, 5).unwrap() > 0);
        assert_eq!(scale_down(&env, i128::MAX, MAX_SCALE_SPAN), Ok(0));
        assert_eq!(
            scale_down(&env, 1, MAX_SCALE_SPAN + 1),
            Err(Error::InvalidProductState)
        );
    }

    #[test]
    fn depositor_keeper_is_permissionless_bounded_and_preserves_state() {
        let env = Env::default();
        let pool = register_pool(&env);
        let depositor = Address::generate(&env);
        let stashed = Address::generate(&env);
        let missing = Address::generate(&env);
        let deposit_key = DataKey::Deposit(depositor.clone());
        let stashed_key = DataKey::Deposit(stashed.clone());
        let collateral_sum = DataKey::CollateralSum(0);
        let yield_sum = DataKey::YieldSum(1);
        let missing_yield = DataKey::YieldSum(0);
        let missing_collateral = DataKey::CollateralSum(1);
        let unrelated_sum = DataKey::CollateralSum(2);

        env.as_contract(&pool, || {
            instance_set(&env, &DataKey::CurrentScale, &1_u64);
            instance_set(&env, &DataKey::TotalDeposits, &100_i128);
            set_deposit(
                &env,
                &depositor,
                &DepositSnapshot {
                    initial_deposit: 100,
                    product: RATE_SCALE,
                    collateral_sum: 0,
                    yield_sum: 0,
                    scale: 0,
                    stashed_collateral: 0,
                },
            );
            set_deposit(
                &env,
                &stashed,
                &DepositSnapshot {
                    initial_deposit: 0,
                    product: RATE_SCALE,
                    collateral_sum: 0,
                    yield_sum: 0,
                    scale: 0,
                    stashed_collateral: 9,
                },
            );
            set_sum(&env, collateral_sum.clone(), 1);
            set_sum(&env, yield_sum.clone(), 2);
            set_sum(&env, unrelated_sum.clone(), 99);
        });

        let max_ttl = env.ledger().get().max_entry_ttl;
        env.ledger()
            .set_sequence_number(max_ttl - INSTANCE_TTL_THRESHOLD + 1);
        let instance_before = env.deployer().get_contract_instance_ttl(&pool);
        let deposit_before = persistent_ttl(&env, &pool, &deposit_key);
        let stashed_before = persistent_ttl(&env, &pool, &stashed_key);
        let collateral_before = persistent_ttl(&env, &pool, &collateral_sum);
        let yield_before = persistent_ttl(&env, &pool, &yield_sum);
        let unrelated_before = persistent_ttl(&env, &pool, &unrelated_sum);
        let client = StabilityPoolClient::new(&env, &pool);

        client.extend_depositor_ttl(&depositor);

        assert!(env.deployer().get_contract_instance_ttl(&pool) > instance_before);
        assert!(persistent_ttl(&env, &pool, &deposit_key) > deposit_before);
        assert!(persistent_ttl(&env, &pool, &collateral_sum) > collateral_before);
        assert!(persistent_ttl(&env, &pool, &yield_sum) > yield_before);
        assert!(!persistent_has(&env, &pool, &missing_yield));
        assert!(!persistent_has(&env, &pool, &missing_collateral));
        assert_eq!(
            persistent_ttl(&env, &pool, &unrelated_sum),
            unrelated_before
        );

        client.extend_depositor_ttl(&stashed);

        assert!(persistent_ttl(&env, &pool, &stashed_key) > stashed_before);
        assert_eq!(
            persistent_ttl(&env, &pool, &unrelated_sum),
            unrelated_before
        );
        assert_eq!(client.depositor(&stashed).stashed_collateral, 9);
        assert_eq!(
            client.try_extend_depositor_ttl(&missing),
            Err(Ok(Error::NoDeposit))
        );
        assert!(!persistent_has(
            &env,
            &pool,
            &DataKey::Deposit(missing.clone())
        ));
        assert_eq!(client.total_deposits(), 100);
        assert!(env.auths().is_empty());
    }
}

#[contractimpl]
impl StabilityPool {
    pub fn admin(env: Env) -> Result<Address, Error> {
        protocol_shared::governance::admin(&env).map_err(|_| Error::InvalidAdminRegistry)
    }

    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
