/// Price precision is independent from XLM and starUSD token precision.
pub use protocol_shared::price_feed::{PRICE_DECIMALS, PRICE_SCALE};

/// Test feeds reject prices above one million USD per XLM.
pub const MAX_PRICE: i128 = 1_000_000 * PRICE_SCALE;

/// Test feeds reject stale thresholds longer than 30 days.
pub const MAX_PRICE_AGE_SECONDS: u64 = 30 * 24 * 60 * 60;

pub const CONTRACT_VERSION: u32 = 1;
pub const STORAGE_VERSION: u32 = 1;

pub(crate) const INSTANCE_TTL_THRESHOLD: u32 = 120_960;

pub(crate) fn is_valid_price(price: i128) -> bool {
    price > 0 && price <= MAX_PRICE
}

pub(crate) fn is_valid_max_age(max_age: u64) -> bool {
    max_age > 0 && max_age <= MAX_PRICE_AGE_SECONDS
}
