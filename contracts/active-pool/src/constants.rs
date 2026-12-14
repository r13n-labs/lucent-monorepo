pub const CONTRACT_VERSION: u32 = 1;
pub const STORAGE_VERSION: u32 = 1;

/// Roughly one week at five-second ledgers. Writes and the explicit maintenance
/// entrypoint extend the instance to the network maximum once it falls below
/// this threshold.
pub(crate) const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
