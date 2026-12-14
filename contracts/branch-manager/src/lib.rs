#![no_std]

use protocol_shared::{
    branch::{RedemptionBranchState, StabilityPoolClient},
    math::{collateral_ratio, MAX_PROTOCOL_AMOUNT, ONE_YEAR_SECONDS},
    nft::TroveNftClient,
    ordering::SortedTrovesClient,
    pools::{ActivePoolClient, CollSurplusPoolClient, DefaultPoolClient},
    price_feed::{PriceFeedClient, PriceFetch},
    stablecoin::StarUsdControllerClient,
    troves::{
        CoreComponents, RiskParameters, TroveManagerClient, COLLATERAL_GAS_COMPENSATION_DIVISOR,
        MAX_ANNUAL_INTEREST_RATE, RATE_SCALE,
    },
    upgradeable::{self, PendingUpgrade, UpgradeError},
};

mod liquidation;
mod redemption;

pub use liquidation::LiquidationBatch;
pub use redemption::RedemptionProcessed;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env, Executable,
};

const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
const RISK_TIMELOCK_SECONDS: u64 = 7 * 24 * 60 * 60;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;

/// A liquidation touches several contracts and emits trove/pool events.
/// Six troves is the largest reviewed bound that fits the current Mainnet
/// footprint, write-entry, and event-size limits in the worst redistribution
/// path.
pub const MAX_LIQUIDATION_BATCH: u32 = 6;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roles {
    pub borrower_operations: Address,
    pub trove_manager: Address,
    pub trove_nft: Address,
    pub active_pool: Address,
    pub default_pool: Address,
    pub price_feed: Address,
    pub stability_pool: Address,
    pub collateral_surplus_pool: Address,
    pub star_usd_controller: Address,
    pub collateral_registry: Address,
    pub sorted_troves: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRiskParameters {
    pub parameters: RiskParameters,
    pub proposed_at: u64,
    pub executable_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Collateral,
    Roles,
    RiskParameters,
    PendingRiskParameters,
    MintingPaused,
    StorageVersion,
    // An absent guardian follows the current protocol admin. Explicitly
    // delegated guardians remain independent of admin handovers.
    PauseGuardian,
    Bootstrapping,
    // Historical trigger price; its presence also marks committed shutdown.
    ShutdownPrice,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    InvalidCollateral = 3,
    NotAdmin = 4,
    InvalidRiskParameters = 5,
    RolesAlreadyBound = 6,
    RolesNotBound = 7,
    InvalidRole = 8,
    InvalidRoleConfiguration = 9,
    RiskProposalMissing = 10,
    RiskTimelockNotElapsed = 11,
    ArithmeticOverflow = 12,
    ShutdownThresholdNotReached = 13,
    AlreadyShutdown = 14,
    InvalidPriceFeedPrice = 15,
    NoPendingUpgrade = 16,
    InvalidUpgradeWasmHash = 17,
    UpgradeTimelockNotElapsed = 18,
    UpgradeArithmeticOverflow = 19,
    UnauthorizedOperator = 20,
    EmptyLiquidationBatch = 21,
    LiquidationBatchTooLarge = 22,
    NothingToLiquidate = 23,
    CannotRedistribute = 24,
    InvalidRedemption = 25,
    NotShutdown = 26,
    UnauthorizedPriceFeed = 27,
    InvalidPauseGuardian = 28,
    UnauthorizedPause = 29,
    BootstrapNotComplete = 30,
    BootstrapTroveMissing = 31,
    InvalidAdminRegistry = 32,
}

#[contractevent(topics = ["branch_manager", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    #[topic]
    pub collateral: Address,
    pub admin: Address,
}

#[contractevent(topics = ["branch_manager", "roles_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RolesBound {
    pub roles: Roles,
}

#[contractevent(topics = ["risk", "proposed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RiskProposed {
    pub executable_at: u64,
    pub parameters: RiskParameters,
}

#[contractevent(topics = ["risk", "executed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RiskExecuted {
    pub parameters: RiskParameters,
}

#[contractevent(topics = ["risk", "cancelled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RiskCancelled {
    pub parameters: RiskParameters,
}

#[contractevent(topics = ["branch", "shutdown"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchShutdown {
    pub timestamp: u64,
    pub collateral_ratio: i128,
}

#[contractevent(topics = ["branch", "price_feed_failure"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceFeedFailureShutdown {
    #[topic]
    pub price_feed: Address,
    pub timestamp: u64,
    pub shutdown_price: i128,
}

#[contractevent(topics = ["minting", "pause_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MintingPauseChanged {
    #[topic]
    pub authority: Address,
    pub paused: bool,
}

#[contractevent(topics = ["minting", "guardian_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseGuardianChanged {
    #[topic]
    pub old_guardian: Address,
    pub new_guardian: Address,
}

#[contractevent(topics = ["minting", "bootstrap_complete"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BootstrapCompleted {
    #[topic]
    pub admin: Address,
}

#[contract]
pub struct BranchManager;

fn valid_admin(address: &Address) -> bool {
    matches!(
        address.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

fn valid_risk(parameters: &RiskParameters) -> bool {
    parameters.shutdown_collateral_ratio >= RATE_SCALE
        && parameters.shutdown_collateral_ratio <= parameters.minimum_collateral_ratio
        && parameters.minimum_collateral_ratio > RATE_SCALE
        && parameters.minimum_collateral_ratio < parameters.critical_collateral_ratio
        && parameters.critical_collateral_ratio < 2 * RATE_SCALE
        && parameters.batch_collateral_ratio_buffer >= 0
        && parameters
            .minimum_collateral_ratio
            .checked_add(parameters.batch_collateral_ratio_buffer)
            .is_some_and(|ratio| ratio < 2 * RATE_SCALE)
        && parameters.minimum_debt > 0
        && parameters.minimum_debt <= MAX_PROTOCOL_AMOUNT
        && parameters.debt_cap >= parameters.minimum_debt
        && parameters.debt_cap <= MAX_PROTOCOL_AMOUNT
        && parameters.minimum_annual_interest_rate >= 0
        && parameters.minimum_annual_interest_rate <= parameters.maximum_annual_interest_rate
        && parameters.maximum_annual_interest_rate <= MAX_ANNUAL_INTEREST_RATE
        && parameters.maximum_annual_batch_fee >= 0
        && parameters.maximum_annual_batch_fee <= RATE_SCALE
        && parameters.minimum_rate_change_period > 0
        && parameters.rate_change_cooldown >= parameters.minimum_rate_change_period
        && parameters.upfront_interest_period > 0
        && parameters.upfront_interest_period <= ONE_YEAR_SECONDS
        && (0..=RATE_SCALE).contains(&parameters.stability_pool_yield_split)
        && parameters.liquidation_penalty_sp >= 0
        && parameters.liquidation_penalty_sp <= RATE_SCALE / 2
        && parameters.liquidation_penalty_redist >= 0
        && parameters.liquidation_penalty_redist <= RATE_SCALE / 2
        && parameters.collateral_gas_comp_divisor == COLLATERAL_GAS_COMPENSATION_DIVISOR
        && parameters.collateral_gas_comp_cap > 0
        && parameters.minimum_stability_pool_balance > 0
        && parameters.minimum_stability_pool_balance <= parameters.minimum_debt
        && (0..=RATE_SCALE / 10).contains(&parameters.urgent_redemption_bonus)
        && (0..=RATE_SCALE).contains(&parameters.redemption_fee_floor)
}

fn admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

fn collateral(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Collateral)
        .ok_or(Error::NotInitialized)
}

fn roles(env: &Env) -> Result<Roles, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Roles)
        .ok_or(Error::RolesNotBound)
}

fn risk(env: &Env) -> Result<RiskParameters, Error> {
    env.storage()
        .instance()
        .get(&DataKey::RiskParameters)
        .ok_or(Error::NotInitialized)
}

fn require_admin(env: &Env, address: &Address) -> Result<(), Error> {
    if admin(env)? != *address {
        return Err(Error::NotAdmin);
    }
    address.require_auth();
    Ok(())
}

fn pause_guardian(env: &Env) -> Result<Address, Error> {
    match env.storage().instance().get(&DataKey::PauseGuardian) {
        Some(guardian) => Ok(guardian),
        None => admin(env),
    }
}

fn bootstrapping(env: &Env) -> bool {
    // Existing deployed branches predate the explicit bootstrap state and
    // have already completed their launch sequence.
    env.storage()
        .instance()
        .get(&DataKey::Bootstrapping)
        .unwrap_or(false)
}

fn require_pause_authority(env: &Env, authority: &Address) -> Result<(), Error> {
    // The registry authenticates its caller and authorizes this exact nested
    // invocation. Check it first: calling back into it would be Soroban re-entry.
    if protocol_shared::governance::registry(env) == *authority {
        authority.require_auth();
        return Ok(());
    }
    if pause_guardian(env)? == *authority || admin(env)? == *authority {
        authority.require_auth();
        return Ok(());
    }
    Err(Error::UnauthorizedPause)
}

fn require_unpause_authority(env: &Env, authority: &Address) -> Result<(), Error> {
    if protocol_shared::governance::registry(env) == *authority {
        authority.require_auth();
        return Ok(());
    }
    require_admin(env, authority)
}

fn extend_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

fn validate_roles(env: &Env, value: &Roles) -> Result<(), Error> {
    let addresses = [
        &value.borrower_operations,
        &value.trove_manager,
        &value.trove_nft,
        &value.active_pool,
        &value.default_pool,
        &value.price_feed,
        &value.stability_pool,
        &value.collateral_surplus_pool,
        &value.star_usd_controller,
        &value.collateral_registry,
        &value.sorted_troves,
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
    let expected_collateral = collateral(env)?;
    if !matches!(
        ActivePoolClient::new(env, &value.active_pool).try_collateral_sac(),
        Ok(Ok(address)) if address == expected_collateral
    ) || !matches!(
        ActivePoolClient::new(env, &value.active_pool).try_borrower_operations(),
        Ok(Ok(address)) if address == value.borrower_operations
    ) || !matches!(
        ActivePoolClient::new(env, &value.active_pool).try_trove_manager(),
        Ok(Ok(address)) if address == value.trove_manager
    ) || !matches!(
        ActivePoolClient::new(env, &value.active_pool).try_default_pool(),
        Ok(Ok(address)) if address == value.default_pool
    ) || !matches!(
        TroveManagerClient::new(env, &value.trove_manager).try_collateral_sac(),
        Ok(Ok(address)) if address == expected_collateral
    ) || !matches!(
        TroveNftClient::new(env, &value.trove_nft)
            .try_matches_components(&value.trove_manager, &value.borrower_operations),
        Ok(Ok(true))
    ) || !matches!(
        DefaultPoolClient::new(env, &value.default_pool).try_collateral_sac(),
        Ok(Ok(address)) if address == expected_collateral
    ) || !matches!(
        DefaultPoolClient::new(env, &value.default_pool).try_active_pool(),
        Ok(Ok(address)) if address == value.active_pool
    ) || !matches!(
        DefaultPoolClient::new(env, &value.default_pool).try_trove_manager(),
        Ok(Ok(address)) if address == value.trove_manager
    ) || !matches!(
        PriceFeedClient::new(env, &value.price_feed).try_asset(),
        Ok(Ok(address)) if address == expected_collateral
    ) || !matches!(
        CollSurplusPoolClient::new(env, &value.collateral_surplus_pool).try_collateral(),
        Ok(Ok(address)) if address == expected_collateral
    ) || !matches!(
        CollSurplusPoolClient::new(env, &value.collateral_surplus_pool).try_trove_manager(),
        Ok(Ok(address)) if address == value.trove_manager
    ) || !matches!(
        CollSurplusPoolClient::new(env, &value.collateral_surplus_pool).try_borrower_operations(),
        Ok(Ok(address)) if address == value.borrower_operations
    ) || !matches!(
        CollSurplusPoolClient::new(env, &value.collateral_surplus_pool).try_branch_manager(),
        Ok(Ok(address)) if address == env.current_contract_address()
    ) || !matches!(
        StabilityPoolClient::new(env, &value.stability_pool).try_collateral(),
        Ok(Ok(address)) if address == expected_collateral
    ) || !matches!(
        StabilityPoolClient::new(env, &value.stability_pool).try_branch_manager(),
        Ok(Ok(address)) if address == env.current_contract_address()
    ) || !matches!(
        StabilityPoolClient::new(env, &value.stability_pool).try_matches_components(
            &value.active_pool,
            &value.trove_manager,
            &value.star_usd_controller,
            &env.current_contract_address(),
        ),
        Ok(Ok(true))
    ) || !matches!(
        ActivePoolClient::new(env, &value.active_pool).try_branch_manager(),
        Ok(Ok(address)) if address == env.current_contract_address()
    ) || !matches!(
        ActivePoolClient::new(env, &value.active_pool).try_star_usd_controller(),
        Ok(Ok(address)) if address == value.star_usd_controller
    ) || !matches!(
        StabilityPoolClient::new(env, &value.stability_pool).try_star_usd(),
        Ok(Ok(address)) if matches!(
            StarUsdControllerClient::new(env, &value.star_usd_controller).try_sac(),
            Ok(Ok(star_usd)) if star_usd == address
        )
    ) || !matches!(
        StarUsdControllerClient::new(env, &value.star_usd_controller).try_collateral_registry(),
        Ok(Ok(address)) if address == value.collateral_registry
    ) || !matches!(
        SortedTrovesClient::new(env, &value.sorted_troves).try_trove_manager(),
        Ok(Ok(address)) if address == value.trove_manager
    ) {
        return Err(Error::InvalidRoleConfiguration);
    }
    Ok(())
}

fn system_collateral_ratio(env: &Env, price: i128) -> Result<i128, Error> {
    if price <= 0 {
        return Err(Error::InvalidPriceFeedPrice);
    }
    let value = roles(env)?;
    let collateral = ActivePoolClient::new(env, &value.active_pool)
        .accounted_collateral()
        .checked_add(DefaultPoolClient::new(env, &value.default_pool).accounted_collateral())
        .ok_or(Error::ArithmeticOverflow)?;
    let debt = ActivePoolClient::new(env, &value.active_pool)
        .debt()
        .checked_add(DefaultPoolClient::new(env, &value.default_pool).debt())
        .ok_or(Error::ArithmeticOverflow)?;
    collateral_ratio(env, collateral, debt, price).map_err(|_| Error::ArithmeticOverflow)
}

fn apply_price_feed_shutdown(
    env: &Env,
    value: &Roles,
    last_good_price: i128,
) -> Result<u64, Error> {
    let active = ActivePoolClient::new(env, &value.active_pool);
    let existing = active.shutdown_at();
    if existing != 0 {
        return Ok(existing);
    }
    store_shutdown_price(env, last_good_price)?;
    let timestamp = active.set_shutdown(&env.current_contract_address());
    PriceFeedFailureShutdown {
        price_feed: value.price_feed.clone(),
        timestamp,
        shutdown_price: last_good_price,
    }
    .publish(env);
    extend_ttl(env);
    Ok(timestamp)
}

fn fetch_price(env: &Env, value: &Roles) -> Result<PriceFetch, Error> {
    let fetched =
        PriceFeedClient::new(env, &value.price_feed).fetch_price(&env.current_contract_address());
    handle_price_fetch(env, value, fetched)
}

fn handle_price_fetch(env: &Env, value: &Roles, fetched: PriceFetch) -> Result<PriceFetch, Error> {
    // The price feed returns before shutdown is applied: no A -> B -> A re-entry.
    if fetched.price.price <= 0 {
        return Err(Error::InvalidPriceFeedPrice);
    }
    if fetched.new_failure {
        apply_price_feed_shutdown(env, value, fetched.price.price)?;
    }
    Ok(fetched)
}

fn store_shutdown_price(env: &Env, price: i128) -> Result<(), Error> {
    if price <= 0 {
        return Err(Error::InvalidPriceFeedPrice);
    }
    env.storage()
        .instance()
        .set(&DataKey::ShutdownPrice, &price);
    Ok(())
}

#[contractimpl]
impl BranchManager {
    pub fn __constructor(
        env: Env,
        admin_registry: Address,
        collateral_address: Address,
        parameters: RiskParameters,
        bootstrapping: bool,
    ) {
        let admin_address = protocol_shared::governance::initialize(&env, &admin_registry);
        if !valid_admin(&admin_address) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(
            collateral_address.executable(),
            Some(Executable::StellarAsset)
        ) {
            panic_with_error!(&env, Error::InvalidCollateral);
        }
        if !valid_risk(&parameters) {
            panic_with_error!(&env, Error::InvalidRiskParameters);
        }
        let storage = env.storage().instance();
        storage.set(&DataKey::Collateral, &collateral_address);
        storage.set(&DataKey::RiskParameters, &parameters);
        // Production branches start in a distinct bootstrap state. Test-only
        // fixtures may opt into a live branch directly to avoid seeding an
        // unrelated trove into every economic test.
        storage.set(&DataKey::MintingPaused, &bootstrapping);
        // An absent guardian follows the current protocol admin.
        storage.set(&DataKey::Bootstrapping, &bootstrapping);
        storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);
        Initialized {
            collateral: collateral_address,
            admin: admin_address,
        }
        .publish(&env);
        extend_ttl(&env);
    }

    pub fn bind_roles(env: Env, admin_address: Address, value: Roles) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        if env.storage().instance().has(&DataKey::Roles) {
            return Err(Error::RolesAlreadyBound);
        }
        if value.collateral_registry != protocol_shared::governance::registry(&env) {
            return Err(Error::InvalidAdminRegistry);
        }
        validate_roles(&env, &value)?;
        env.storage().instance().set(&DataKey::Roles, &value);
        RolesBound { roles: value }.publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn risk_parameters(env: Env) -> Result<RiskParameters, Error> {
        risk(&env)
    }

    pub fn matches_components(env: Env, components: CoreComponents) -> Result<bool, Error> {
        let value = roles(&env)?;
        Ok(value.borrower_operations == components.borrower_operations
            && value.trove_manager == components.trove_manager
            && value.trove_nft == components.trove_nft
            && value.active_pool == components.active_pool
            && value.default_pool == components.default_pool
            && value.collateral_surplus_pool == components.collateral_surplus_pool
            && value.price_feed == components.price_feed
            && value.star_usd_controller == components.star_usd_controller)
    }

    pub fn propose_risk_parameters(
        env: Env,
        admin_address: Address,
        parameters: RiskParameters,
    ) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        if !valid_risk(&parameters) {
            return Err(Error::InvalidRiskParameters);
        }
        let proposed_at = env.ledger().timestamp();
        let executable_at = proposed_at
            .checked_add(RISK_TIMELOCK_SECONDS)
            .ok_or(Error::ArithmeticOverflow)?;
        env.storage().instance().set(
            &DataKey::PendingRiskParameters,
            &PendingRiskParameters {
                parameters: parameters.clone(),
                proposed_at,
                executable_at,
            },
        );
        RiskProposed {
            executable_at,
            parameters,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn execute_risk_parameters(env: Env) -> Result<RiskParameters, Error> {
        let pending: PendingRiskParameters = env
            .storage()
            .instance()
            .get(&DataKey::PendingRiskParameters)
            .ok_or(Error::RiskProposalMissing)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::RiskTimelockNotElapsed);
        }
        let value = roles(&env)?;
        ActivePoolClient::new(&env, &value.active_pool)
            .mint_agg_interest(&env.current_contract_address());
        ActivePoolClient::new(&env, &value.active_pool).set_stability_pool_yield_split(
            &env.current_contract_address(),
            &pending.parameters.stability_pool_yield_split,
        );
        StabilityPoolClient::new(&env, &value.stability_pool).set_minimum_reserve(
            &env.current_contract_address(),
            &pending.parameters.minimum_stability_pool_balance,
        );
        env.storage()
            .instance()
            .set(&DataKey::RiskParameters, &pending.parameters);
        env.storage()
            .instance()
            .remove(&DataKey::PendingRiskParameters);
        RiskExecuted {
            parameters: pending.parameters.clone(),
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(pending.parameters)
    }

    pub fn pending_risk_parameters(env: Env) -> Option<PendingRiskParameters> {
        env.storage()
            .instance()
            .get(&DataKey::PendingRiskParameters)
    }

    pub fn cancel_risk_parameters(env: Env, admin_address: Address) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        let pending: PendingRiskParameters = env
            .storage()
            .instance()
            .get(&DataKey::PendingRiskParameters)
            .ok_or(Error::RiskProposalMissing)?;
        env.storage()
            .instance()
            .remove(&DataKey::PendingRiskParameters);
        RiskCancelled {
            parameters: pending.parameters,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn set_pause_guardian(
        env: Env,
        admin_address: Address,
        new_guardian: Address,
    ) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        if !valid_admin(&new_guardian) {
            return Err(Error::InvalidPauseGuardian);
        }
        let old_guardian = pause_guardian(&env)?;
        if new_guardian == admin_address {
            env.storage().instance().remove(&DataKey::PauseGuardian);
        } else {
            env.storage()
                .instance()
                .set(&DataKey::PauseGuardian, &new_guardian);
        }
        PauseGuardianChanged {
            old_guardian,
            new_guardian,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn pause_guardian(env: Env) -> Result<Address, Error> {
        pause_guardian(&env)
    }

    pub fn bootstrapping(env: Env) -> bool {
        bootstrapping(&env)
    }

    pub fn complete_bootstrap(env: Env, admin_address: Address) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        if !bootstrapping(&env) {
            return Ok(());
        }
        let value = roles(&env)?;
        if TroveManagerClient::new(&env, &value.trove_manager).active_count() == 0 {
            return Err(Error::BootstrapTroveMissing);
        }
        env.storage()
            .instance()
            .set(&DataKey::Bootstrapping, &false);
        BootstrapCompleted {
            admin: admin_address,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn pause_minting_debt(env: Env, authority: Address) -> Result<(), Error> {
        require_pause_authority(&env, &authority)?;
        env.storage().instance().set(&DataKey::MintingPaused, &true);
        MintingPauseChanged {
            authority,
            paused: true,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn unpause_minting_debt(env: Env, authority: Address) -> Result<(), Error> {
        require_unpause_authority(&env, &authority)?;
        if bootstrapping(&env) {
            return Err(Error::BootstrapNotComplete);
        }
        env.storage()
            .instance()
            .set(&DataKey::MintingPaused, &false);
        MintingPauseChanged {
            authority,
            paused: false,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn minting_debt_allowed(env: Env) -> Result<bool, Error> {
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::MintingPaused)
            .ok_or(Error::NotInitialized)?;
        if paused {
            return Ok(false);
        }
        let value = roles(&env)?;
        Ok(ActivePoolClient::new(&env, &value.active_pool).shutdown_at() == 0)
    }

    pub fn shutdown_time(env: Env) -> Result<u64, Error> {
        Ok(ActivePoolClient::new(&env, &roles(&env)?.active_pool).shutdown_at())
    }

    pub fn price_feed(env: Env) -> Result<Address, Error> {
        Ok(roles(&env)?.price_feed)
    }

    /// Permissionless price fetch, including the permanent failure transition.
    pub fn fetch_price(env: Env) -> Result<PriceFetch, Error> {
        fetch_price(&env, &roles(&env)?)
    }

    pub fn shutdown_price(env: Env) -> Result<i128, Error> {
        let value = roles(&env)?;
        if ActivePoolClient::new(&env, &value.active_pool).shutdown_at() == 0 {
            return Ok(0);
        }
        Ok(fetch_price(&env, &value)?.price.price)
    }

    pub fn total_collateral_ratio(env: Env) -> Result<i128, Error> {
        let value = roles(&env)?;
        let price = fetch_price(&env, &value)?.price.price;
        system_collateral_ratio(&env, price)
    }

    pub fn total_debt(env: Env) -> Result<i128, Error> {
        let value = roles(&env)?;
        ActivePoolClient::new(&env, &value.active_pool)
            .debt()
            .checked_add(DefaultPoolClient::new(&env, &value.default_pool).debt())
            .ok_or(Error::ArithmeticOverflow)
    }

    pub fn unbacked_debt(env: Env) -> Result<i128, Error> {
        let value = roles(&env)?;
        let debt = Self::total_debt(env.clone())?;
        Ok(debt
            .saturating_sub(StabilityPoolClient::new(&env, &value.stability_pool).total_deposits()))
    }

    pub fn redemption_price(env: Env) -> Result<i128, Error> {
        let value = roles(&env)?;
        let fetched = PriceFeedClient::new(&env, &value.price_feed)
            .fetch_redemption_price(&env.current_contract_address());
        Ok(handle_price_fetch(&env, &value, fetched)?.price.price)
    }

    pub fn redeemable(env: Env) -> Result<bool, Error> {
        if Self::shutdown_time(env.clone())? != 0 {
            return Ok(false);
        }
        let value = roles(&env)?;
        let price = fetch_price(&env, &value)?.price.price;
        Ok(Self::shutdown_time(env.clone())? == 0
            && system_collateral_ratio(&env, price)? >= risk(&env)?.shutdown_collateral_ratio)
    }

    /// Returns all registry quote inputs from one branch invocation. Besides
    /// reducing Soroban Wasm-instantiation cost, this prevents the registry
    /// from mixing values read at different points in the invocation.
    pub fn redemption_state(env: Env) -> Result<RedemptionBranchState, Error> {
        let components = roles(&env)?;
        let parameters = risk(&env)?;
        let active_pool = ActivePoolClient::new(&env, &components.active_pool);
        let default_pool = DefaultPoolClient::new(&env, &components.default_pool);
        // The trigger price is written atomically with shutdown. Keep the pool
        // lookup for legacy branches that shut down before this key existed.
        let already_shutdown =
            env.storage().instance().has(&DataKey::ShutdownPrice) || active_pool.shutdown_at() != 0;
        let fetched = if already_shutdown {
            None
        } else {
            Some(fetch_price(&env, &components)?)
        };
        let new_shutdown = fetched.as_ref().is_some_and(|value| value.new_failure);
        let failed = already_shutdown || new_shutdown;
        let (active_debt, default_debt, total_collateral) = if failed {
            // Shutdown settles pending interest before the debt is quoted.
            (active_pool.debt(), default_pool.debt(), 0)
        } else {
            let active = active_pool.pool_totals();
            let default = default_pool.pool_totals();
            let collateral = active
                .collateral
                .checked_add(default.collateral)
                .ok_or(Error::ArithmeticOverflow)?;
            (active.debt, default.debt, collateral)
        };
        let total_debt = active_debt
            .checked_add(default_debt)
            .ok_or(Error::ArithmeticOverflow)?;
        if failed {
            return Ok(RedemptionBranchState {
                total_debt,
                unbacked_debt: 0,
                price: fetched.map_or(0, |value| value.price.price),
                redemption_fee_floor: parameters.redemption_fee_floor,
                redeemable: false,
                new_shutdown,
            });
        }

        let price = fetched.ok_or(Error::InvalidPriceFeedPrice)?.price.price;
        let unbacked_debt = total_debt.saturating_sub(
            StabilityPoolClient::new(&env, &components.stability_pool).total_deposits(),
        );
        let ratio = collateral_ratio(&env, total_collateral, total_debt, price)
            .map_err(|_| Error::ArithmeticOverflow)?;
        Ok(RedemptionBranchState {
            total_debt,
            unbacked_debt,
            price,
            redemption_fee_floor: parameters.redemption_fee_floor,
            redeemable: ratio >= parameters.shutdown_collateral_ratio,
            new_shutdown: false,
        })
    }

    pub fn shutdown(env: Env) -> Result<u64, Error> {
        let value = roles(&env)?;
        let active = ActivePoolClient::new(&env, &value.active_pool);
        if active.shutdown_at() != 0 {
            return Err(Error::AlreadyShutdown);
        }
        let fetched = fetch_price(&env, &value)?;
        if fetched.new_failure {
            return Ok(active.shutdown_at());
        }
        let price = fetched.price.price;
        let ratio = system_collateral_ratio(&env, price)?;
        if ratio >= risk(&env)?.shutdown_collateral_ratio {
            return Err(Error::ShutdownThresholdNotReached);
        }
        store_shutdown_price(&env, price)?;
        let timestamp = active.set_shutdown(&env.current_contract_address());
        BranchShutdown {
            timestamp,
            collateral_ratio: ratio,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(timestamp)
    }

    /// Irreversibly shuts the branch down after the registered price feed
    /// has detected terminal failure under its configured source policy. Unlike
    /// `shutdown`, this path intentionally has no collateral-ratio
    /// check because a trustworthy current price is unavailable.
    /// `last_good_price` is supplied by the authenticated price feed because a
    /// callback into that price feed would be forbidden Soroban re-entry.
    ///
    /// Repeated callbacks return the original shutdown timestamp instead of
    /// reverting. This lets an independent price-feed failure-report invocation
    /// land harmlessly if another invocation already shut down the branch.
    pub fn shutdown_from_price_feed_failure(
        env: Env,
        price_feed: Address,
        last_good_price: i128,
    ) -> Result<u64, Error> {
        let value = roles(&env)?;
        if price_feed != value.price_feed {
            return Err(Error::UnauthorizedPriceFeed);
        }
        price_feed.require_auth();

        apply_price_feed_shutdown(&env, &value, last_good_price)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        admin(&env)
    }

    pub fn collateral(env: Env) -> Result<Address, Error> {
        collateral(&env)
    }

    pub fn roles(env: Env) -> Result<Roles, Error> {
        roles(&env)
    }

    /// The branch's Trove NFT, so a metadata renderer bound to it can be
    /// checked against this branch.
    pub fn trove_nft(env: Env) -> Result<Address, Error> {
        Ok(roles(&env)?.trove_nft)
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        env.storage()
            .instance()
            .get(&DataKey::StorageVersion)
            .ok_or(Error::NotInitialized)
    }

    pub fn extend_ttl(env: Env) {
        extend_ttl(&env);
    }

    pub fn propose_upgrade(
        env: Env,
        admin_address: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin_address: Address) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        upgradeable::cancel_upgrade(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin_address: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin_address)?;
        upgradeable::execute_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        upgradeable::pending_upgrade(&env)
    }

    pub fn upgrade_timelock() -> u64 {
        upgradeable::upgrade_timelock()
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

#[contractimpl]
impl BranchManager {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
