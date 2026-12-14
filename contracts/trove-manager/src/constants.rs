pub const CONTRACT_VERSION: u32 = 1;
pub const STORAGE_VERSION: u32 = 1;
/// Bound chosen from the full batch-rate update path (read every trove,
/// remove every ordering node, then reinsert it) under Mainnet footprint
/// limits.
pub const MAX_BATCH_TROVES: u32 = 22;
/// Maximum settled batch debt represented by one debt share. The guard only
/// applies when debt is added, so liquidations and redemptions cannot be
/// blocked after a very long period of share-price growth.
pub(crate) const MAX_BATCH_DEBT_PER_SHARE: i128 = 1_000_000_000;
pub(crate) const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
pub(crate) const PERSISTENT_TTL_THRESHOLD: u32 = 2_592_000;
