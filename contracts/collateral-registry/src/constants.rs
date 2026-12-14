/// Maximum number of active plus pending collateral branches.
///
/// This is a resource-safety boundary. Changing it requires a reviewed Wasm
/// upgrade and validation against existing registry state.
pub const MAX_COLLATERALS: u32 = 10;

/// Maximum number of branch contracts paused or unpaused by one registry
/// invocation.
///
/// The registry coordinates all-branch policy changes through bounded batches.
/// Keeping this below the registry capacity avoids assuming that ten nested
/// Wasm invocations will fit every network resource envelope.
pub const MAX_BRANCHES_PER_BATCH: u32 = 3;

/// Minimum delay between proposing and activating a collateral branch.
pub const BRANCH_ACTIVATION_TIMELOCK_SECONDS: u64 = 24 * 60 * 60;

/// Contract implementation version exposed to deployment and monitoring tools.
#[cfg(not(feature = "upgrade-rehearsal-v2"))]
pub const CONTRACT_VERSION: u32 = 1;

/// Test-only second implementation used to exercise a real Wasm replacement.
#[cfg(feature = "upgrade-rehearsal-v2")]
pub const CONTRACT_VERSION: u32 = 2;

/// Version of the instance-storage layout initialized by this implementation.
pub const STORAGE_VERSION: u32 = 1;

/// Extend instance and code TTL when fewer than this many ledgers remain.
pub(crate) const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
