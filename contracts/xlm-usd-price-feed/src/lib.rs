#![no_std]

//! Production XLM/USD price feed over one or two SEP-40 sources.
//!
//! A live price requires a fresh acceptable source observation. Last-good is
//! retained only as the frozen price for terminal shutdown and final unwind.
//! Branch-only fetches return failure status without a callback, avoiding
//! Soroban re-entry. Successful exits and direct reads can commit shutdown.

use protocol_shared::{
    branch::BranchManagerClient,
    price_feed::{
        PriceData, PriceFeedFailureShutdownClient, PriceFetch, Sep40Asset, Sep40OracleClient,
        PRICE_DECIMALS, PRICE_SCALE,
    },
    upgradeable::{self, PendingUpgrade, UpgradeError},
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, BytesN, Env, Executable, Symbol,
};

const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
const MAX_PRICE: i128 = 1_000_000 * PRICE_SCALE;
const MAX_SOURCE_DECIMALS: u32 = 18;
const MAX_PRIMARY_SOURCE_AGE: u64 = 12 * 60;
const MAX_SECONDARY_SOURCE_AGE: u64 = 13 * 60 * 60;
const REDEMPTION_DEVIATION: i128 = PRICE_SCALE / 50;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleSource {
    pub oracle: Address,
    pub expected_base: Sep40Asset,
    pub query_asset: Sep40Asset,
    pub decimals: u32,
    pub max_age: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
// Contract ABI unions cannot use heap indirection; the large dual payload is
// only handled during configuration reads, not in a price-processing loop.
#[allow(clippy::large_enum_variant)]
pub enum SourcePolicy {
    Single,
    Dual(OracleSource),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceFeedConfig {
    pub primary: OracleSource,
    pub source_policy: SourcePolicy,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PricingMode {
    Single,
    PrimaryOnly,
    SecondaryOnly,
    DualAgreed,
    DualDiverged,
    Terminal,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceQuote {
    pub price: PriceData,
    pub redemption_price: PriceData,
    pub mode: PricingMode,
}

fn uniform_quote(price: PriceData, mode: PricingMode) -> PriceQuote {
    PriceQuote {
        redemption_price: price.clone(),
        price,
        mode,
    }
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    XlmSac,
    Primary,
    SourcePolicy,
    LastQuote,
    StorageVersion,
    BranchManager,
    TerminalFailure,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAdmin = 1,
    InvalidXlmSac = 2,
    InvalidSource = 3,
    DuplicateSource = 4,
    InvalidSourceAge = 5,
    // Code 6 was InvalidFallbackAge in the pre-launch draft; never reuse it.
    // Code 7 was InvalidDeviation; never reuse it.
    InvalidSourcePrice = 8,
    // Code 9 was SourceDisagreement; never reuse it.
    TerminalFailure = 10,
    // Code 11 belonged to a pre-deployment draft that returned an error while
    // the failure-report call refreshed live price state. It stays reserved
    // because returning an error would roll back that refresh.
    InvalidBranchManager = 12,
    NotAdmin = 13,
    NotInitialized = 14,
    ArithmeticOverflow = 15,
    NoPendingUpgrade = 16,
    InvalidUpgradeWasmHash = 17,
    UpgradeTimelockNotElapsed = 18,
    UpgradeArithmeticOverflow = 19,
    BranchAlreadyBound = 20,
    BranchNotBound = 21,
    UnauthorizedBranch = 22,
    NoUsableSource = 23,
    InvalidAdminRegistry = 24,
}

#[contractevent(topics = ["price_feed", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceFeedInitialized {
    #[topic]
    pub xlm_sac: Address,
    pub primary: OracleSource,
    pub source_policy: SourcePolicy,
    pub initial_price: PriceData,
    pub redemption_price: PriceData,
    pub mode: PricingMode,
}

#[contractevent(topics = ["price_feed", "price_accepted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceAccepted {
    pub price: PriceData,
    pub redemption_price: PriceData,
    pub mode: PricingMode,
}

#[contractevent(topics = ["price_feed", "terminal_failure"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TerminalFailureReported {
    #[topic]
    pub branch_manager: Address,
    pub shutdown_at: u64,
    pub last_good_price: PriceData,
}

#[contractevent(topics = ["price_feed", "failure_detected"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TerminalFailureDetected {
    pub last_good_price: PriceData,
}

#[contractevent(topics = ["price_feed", "branch_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchBound {
    pub branch_manager: Address,
}

#[contract]
pub struct XlmUsdPriceFeed;

fn valid_admin(address: &Address) -> bool {
    matches!(
        address.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

fn admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

fn require_admin(env: &Env, authority: &Address) -> Result<(), Error> {
    if admin(env)? != *authority {
        return Err(Error::NotAdmin);
    }
    authority.require_auth();
    Ok(())
}

fn read<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(
    env: &Env,
    key: &DataKey,
) -> Result<T, Error> {
    env.storage()
        .instance()
        .get(key)
        .ok_or(Error::NotInitialized)
}

fn power_of_ten(exponent: u32) -> Result<i128, Error> {
    let mut value = 1_i128;
    for _ in 0..exponent {
        value = value.checked_mul(10).ok_or(Error::ArithmeticOverflow)?;
    }
    Ok(value)
}

fn normalize_price(price: i128, decimals: u32) -> Result<i128, Error> {
    if price <= 0 || decimals > MAX_SOURCE_DECIMALS {
        return Err(Error::InvalidSourcePrice);
    }
    let normalized = if decimals < PRICE_DECIMALS {
        price
            .checked_mul(power_of_ten(PRICE_DECIMALS - decimals)?)
            .ok_or(Error::ArithmeticOverflow)?
    } else if decimals > PRICE_DECIMALS {
        price / power_of_ten(decimals - PRICE_DECIMALS)?
    } else {
        price
    };
    if normalized <= 0 || normalized > MAX_PRICE {
        Err(Error::InvalidSourcePrice)
    } else {
        Ok(normalized)
    }
}

fn validate_source(
    env: &Env,
    source: &OracleSource,
    xlm_sac: &Address,
    max_age: u64,
) -> Result<(), Error> {
    if source.max_age == 0 || source.max_age > max_age {
        return Err(Error::InvalidSourceAge);
    }
    let native_xlm = Sep40Asset::Stellar(xlm_sac.clone());
    let symbolic_xlm = Sep40Asset::Other(symbol_short!("XLM"));
    if !matches!(source.oracle.executable(), Some(Executable::Wasm(_)))
        || source.oracle == env.current_contract_address()
        || source.decimals > MAX_SOURCE_DECIMALS
        || source.expected_base != Sep40Asset::Other(symbol_short!("USD"))
        || (source.query_asset != native_xlm && source.query_asset != symbolic_xlm)
    {
        return Err(Error::InvalidSource);
    }
    let client = Sep40OracleClient::new(env, &source.oracle);
    if !matches!(client.try_base(), Ok(Ok(base)) if base == source.expected_base)
        || !matches!(client.try_decimals(), Ok(Ok(decimals)) if decimals == source.decimals)
        || !matches!(client.try_resolution(), Ok(Ok(resolution)) if resolution > 0)
        || !matches!(
            client.try_assets(),
            Ok(Ok(assets)) if assets.iter().any(|asset| asset == source.query_asset)
        )
    {
        return Err(Error::InvalidSource);
    }
    Ok(())
}

fn source_observation(env: &Env, source: &OracleSource) -> Option<PriceData> {
    let client = Sep40OracleClient::new(env, &source.oracle);
    // Reject changed provider metadata before applying the configured precision.
    if !matches!(client.try_decimals(), Ok(Ok(value)) if value == source.decimals)
        || !matches!(client.try_base(), Ok(Ok(value)) if value == source.expected_base)
    {
        return None;
    }
    let raw = match client.try_lastprice(&source.query_asset) {
        Ok(Ok(Some(value))) => value,
        _ => return None,
    };
    let now = env.ledger().timestamp();
    if raw.timestamp > now || now.checked_sub(raw.timestamp)? > source.max_age {
        return None;
    }
    Some(PriceData {
        price: normalize_price(raw.price, source.decimals).ok()?,
        updated_at: raw.timestamp,
    })
}

fn within_deviation(left: i128, right: i128) -> Result<bool, Error> {
    let lower = left.min(right);
    if lower <= 0 {
        return Err(Error::InvalidSourcePrice);
    }
    let difference = left.abs_diff(right) as i128;
    let spread = difference
        .checked_mul(PRICE_SCALE)
        .ok_or(Error::ArithmeticOverflow)?;
    let allowed = lower
        .checked_mul(REDEMPTION_DEVIATION)
        .ok_or(Error::ArithmeticOverflow)?;
    Ok(spread <= allowed)
}

fn live_price(env: &Env) -> Result<Option<PriceQuote>, Error> {
    let primary: OracleSource = read(env, &DataKey::Primary)?;
    let primary_price = source_observation(env, &primary);
    let secondary = match read(env, &DataKey::SourcePolicy)? {
        SourcePolicy::Single => {
            return Ok(primary_price.map(|p| uniform_quote(p, PricingMode::Single)))
        }
        SourcePolicy::Dual(secondary) => secondary,
    };
    let secondary_price = source_observation(env, &secondary);
    match (primary_price, secondary_price) {
        (Some(left), Some(right)) => {
            let agrees = within_deviation(left.price, right.price)?;
            let (low, high) = if left.price <= right.price {
                (left, right)
            } else {
                (right, left)
            };
            Ok(Some(PriceQuote {
                redemption_price: if agrees { high } else { low.clone() },
                price: low,
                mode: if agrees {
                    PricingMode::DualAgreed
                } else {
                    PricingMode::DualDiverged
                },
            }))
        }
        (Some(value), None) => Ok(Some(uniform_quote(value, PricingMode::PrimaryOnly))),
        (None, Some(value)) => Ok(Some(uniform_quote(value, PricingMode::SecondaryOnly))),
        (None, None) => Ok(None),
    }
}

fn last_good_price(env: &Env) -> Result<PriceData, Error> {
    Ok(read::<PriceQuote>(env, &DataKey::LastQuote)?.price)
}

fn accept_price(env: &Env, quote: &PriceQuote) {
    let previous = read::<PriceQuote>(env, &DataKey::LastQuote).ok();
    if previous.as_ref() == Some(quote) {
        return;
    }
    env.storage().instance().set(&DataKey::LastQuote, quote);
    PriceAccepted {
        price: quote.price.clone(),
        redemption_price: quote.redemption_price.clone(),
        mode: quote.mode.clone(),
    }
    .publish(env);
}

fn terminal_failure(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::TerminalFailure)
        .unwrap_or(false)
}

fn resolved_price(env: &Env, redemption: bool) -> Result<PriceFetch, Error> {
    if terminal_failure(env) {
        extend_ttl(env);
        return Ok(PriceFetch {
            price: last_good_price(env)?,
            new_failure: false,
        });
    }
    if let Some(quote) = live_price(env)? {
        accept_price(env, &quote);
        extend_ttl(env);
        return Ok(PriceFetch {
            price: if redemption {
                quote.redemption_price
            } else {
                quote.price
            },
            new_failure: false,
        });
    }
    let price = last_good_price(env)?;
    env.storage()
        .instance()
        .set(&DataKey::TerminalFailure, &true);
    env.storage().instance().set(
        &DataKey::LastQuote,
        &uniform_quote(price.clone(), PricingMode::Terminal),
    );
    TerminalFailureDetected {
        last_good_price: price.clone(),
    }
    .publish(env);
    extend_ttl(env);
    Ok(PriceFetch {
        price,
        new_failure: true,
    })
}

fn direct_price(env: &Env) -> Result<(PriceData, u64), Error> {
    let fetched = resolved_price(env, false)?;
    let shutdown_at = if terminal_failure(env) {
        let branch = XlmUsdPriceFeed::branch_manager(env.clone())?;
        let timestamp = PriceFeedFailureShutdownClient::new(env, &branch)
            .shutdown_from_price_feed_failure(
                &env.current_contract_address(),
                &fetched.price.price,
            );
        if fetched.new_failure {
            TerminalFailureReported {
                branch_manager: branch,
                shutdown_at: timestamp,
                last_good_price: fetched.price.clone(),
            }
            .publish(env);
        }
        timestamp
    } else {
        0
    };
    Ok((fetched.price, shutdown_at))
}

fn extend_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

#[contractimpl]
impl XlmUsdPriceFeed {
    pub fn __constructor(
        env: Env,
        admin_registry: Address,
        xlm_sac: Address,
        config: PriceFeedConfig,
    ) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(xlm_sac.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidXlmSac);
        }
        if let Err(error) = validate_source(&env, &config.primary, &xlm_sac, MAX_PRIMARY_SOURCE_AGE)
        {
            panic_with_error!(&env, error);
        }
        if let SourcePolicy::Dual(secondary) = &config.source_policy {
            if config.primary.oracle == secondary.oracle {
                panic_with_error!(&env, Error::DuplicateSource);
            }
            if let Err(error) = validate_source(&env, secondary, &xlm_sac, MAX_SECONDARY_SOURCE_AGE)
            {
                panic_with_error!(&env, error);
            }
        }

        let storage = env.storage().instance();
        storage.set(&DataKey::XlmSac, &xlm_sac);
        storage.set(&DataKey::Primary, &config.primary);
        storage.set(&DataKey::SourcePolicy, &config.source_policy);
        storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);

        let initial_price = match live_price(&env) {
            Ok(Some(value)) => value,
            Ok(None) => panic_with_error!(&env, Error::NoUsableSource),
            Err(error) => panic_with_error!(&env, error),
        };
        accept_price(&env, &initial_price);
        PriceFeedInitialized {
            xlm_sac,
            primary: config.primary,
            source_policy: config.source_policy,
            initial_price: initial_price.price,
            redemption_price: initial_price.redemption_price,
            mode: initial_price.mode,
        }
        .publish(&env);
        extend_ttl(&env);
    }

    pub fn asset(env: Env) -> Result<Address, Error> {
        read(&env, &DataKey::XlmSac)
    }

    pub fn quote() -> Symbol {
        symbol_short!("USD")
    }

    pub fn decimals() -> u32 {
        PRICE_DECIMALS
    }

    pub fn max_age(env: Env) -> Result<u64, Error> {
        let primary: OracleSource = read(&env, &DataKey::Primary)?;
        Ok(match read(&env, &DataKey::SourcePolicy)? {
            SourcePolicy::Single => primary.max_age,
            SourcePolicy::Dual(secondary) => primary.max_age.max(secondary.max_age),
        })
    }

    pub fn price(env: Env) -> Result<PriceData, Error> {
        Ok(direct_price(&env)?.0)
    }

    pub fn quote_prices(env: Env) -> Result<PriceQuote, Error> {
        direct_price(&env)?;
        read(&env, &DataKey::LastQuote)
    }

    /// One-time binding prevents arbitrary contracts from committing this
    /// adapter's permanent mode without shutting down its actual branch.
    pub fn bind_branch(env: Env, admin: Address, branch_manager: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if env.storage().instance().has(&DataKey::BranchManager) {
            return Err(Error::BranchAlreadyBound);
        }
        if !matches!(branch_manager.executable(), Some(Executable::Wasm(_))) {
            return Err(Error::InvalidBranchManager);
        }
        let branch = BranchManagerClient::new(&env, &branch_manager);
        if !protocol_shared::governance::matches_registry(
            &env,
            &branch_manager,
            &protocol_shared::governance::registry(&env),
        ) || !matches!(branch.try_admin(), Ok(Ok(value)) if value == admin)
            || !matches!(branch.try_price_feed(), Ok(Ok(value)) if value == env.current_contract_address())
        {
            return Err(Error::InvalidBranchManager);
        }
        env.storage()
            .instance()
            .set(&DataKey::BranchManager, &branch_manager);
        BranchBound { branch_manager }.publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn branch_manager(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::BranchManager)
            .ok_or(Error::BranchNotBound)
    }

    pub fn fetch_price(env: Env, operator: Address) -> Result<PriceFetch, Error> {
        if operator != Self::branch_manager(env.clone())? {
            return Err(Error::UnauthorizedBranch);
        }
        operator.require_auth();
        resolved_price(&env, false)
    }

    pub fn fetch_redemption_price(env: Env, operator: Address) -> Result<PriceFetch, Error> {
        if operator != Self::branch_manager(env.clone())? {
            return Err(Error::UnauthorizedBranch);
        }
        operator.require_auth();
        resolved_price(&env, true)
    }

    pub fn last_good_price(env: Env) -> Result<PriceData, Error> {
        last_good_price(&env)
    }

    pub fn is_terminal(env: Env) -> bool {
        terminal_failure(&env)
    }

    pub fn primary(env: Env) -> Result<OracleSource, Error> {
        read(&env, &DataKey::Primary)
    }

    pub fn source_policy(env: Env) -> Result<SourcePolicy, Error> {
        read(&env, &DataKey::SourcePolicy)
    }

    pub fn report_terminal_failure(env: Env, branch_manager: Address) -> Result<u64, Error> {
        if branch_manager != Self::branch_manager(env.clone())? {
            return Err(Error::InvalidBranchManager);
        }
        Ok(direct_price(&env)?.1)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        admin(&env)
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        read(&env, &DataKey::StorageVersion)
    }

    pub fn extend_ttl(env: Env) {
        extend_ttl(&env);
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

#[cfg(test)]
mod test;

#[contractimpl]
impl XlmUsdPriceFeed {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
