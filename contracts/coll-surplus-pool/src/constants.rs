/// Contract implementation version exposed to deployment and monitoring tools.
pub const CONTRACT_VERSION: u32 = 1;

/// Version of the storage layout initialized by this implementation.
pub const STORAGE_VERSION: u32 = 1;

/// Extend instance/code entries when fewer than roughly one week of ledgers remain.
pub(crate) const INSTANCE_TTL_THRESHOLD: u32 = 120_960;

/// Extend a claim entry when fewer than roughly one week of ledgers remain.
pub(crate) const CLAIM_TTL_THRESHOLD: u32 = 120_960;
