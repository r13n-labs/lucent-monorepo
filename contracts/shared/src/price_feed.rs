use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol, Vec};

pub const PRICE_DECIMALS: u32 = 14;
pub const PRICE_SCALE: i128 = 100_000_000_000_000;

/// Normalized price returned by every Lucent-compatible price feed.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    /// Quote-asset units per whole base asset, scaled by `decimals()`.
    pub price: i128,
    /// Ledger timestamp at which this value was last updated.
    pub updated_at: u64,
}

/// A fetch may transition the branch to permanent final-unwind mode. Borrower
/// openings/adjustments must reject a newly detected failure; exits may finish.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceFetch {
    pub price: PriceData,
    pub new_failure: bool,
}

/// Asset identifier defined by Stellar Ecosystem Proposal 40.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Sep40Asset {
    Stellar(Address),
    Other(Symbol),
}

/// Raw observation returned by a SEP-40 source.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sep40PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// Standard SEP-40 price-feed boundary used by production adapters.
#[contractclient(name = "Sep40OracleClient")]
pub trait Sep40OracleInterface {
    fn base(env: Env) -> Sep40Asset;
    fn assets(env: Env) -> Vec<Sep40Asset>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn price(env: Env, asset: Sep40Asset, timestamp: u64) -> Option<Sep40PriceData>;
    fn prices(env: Env, asset: Sep40Asset, records: u32) -> Option<Vec<Sep40PriceData>>;
    fn lastprice(env: Env, asset: Sep40Asset) -> Option<Sep40PriceData>;
}

/// Minimal read interface shared by test feeds and future production adapters.
///
/// The generated client also exposes `try_*` variants. Consumers must use a
/// failure-aware call when a price-feed address has not already been verified.
#[contractclient(name = "PriceFeedClient")]
pub trait PriceFeedInterface {
    fn asset(env: Env) -> Address;
    fn quote(env: Env) -> Symbol;
    fn decimals(env: Env) -> u32;
    fn max_age(env: Env) -> u64;
    fn price(env: Env) -> PriceData;
    /// Authenticated BranchManager-only fetch without a price-feed callback.
    /// The branch must apply shutdown after a new failure, before returning.
    fn fetch_price(env: Env, operator: Address) -> PriceFetch;
    fn fetch_redemption_price(env: Env, operator: Address) -> PriceFetch;
    fn last_good_price(env: Env) -> PriceData;
}

/// Callback implemented by each branch policy contract for a terminal price-feed
/// failure. The implementation must authenticate the branch's registered
/// price feed; accepting a `price_feed` argument alone is never sufficient. A
/// production adapter uses this for direct price reads or explicit reports,
/// never while that branch is already reading through `fetch_price`.
/// The authenticated price feed supplies its validated last-good price because the
/// branch cannot call back into the price feed during that invocation.
#[contractclient(name = "PriceFeedFailureShutdownClient")]
pub trait PriceFeedFailureShutdownInterface {
    fn shutdown_from_price_feed_failure(
        env: Env,
        price_feed: Address,
        last_good_price: i128,
    ) -> u64;
}
