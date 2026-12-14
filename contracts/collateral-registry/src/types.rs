pub use protocol_shared::registry::Branch;
use soroban_sdk::contracttype;

/// Branch awaiting the registry-level activation delay.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingBranch {
    pub branch: Branch,
    pub proposed_at: u64,
    pub executable_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegistryRedemptionResult {
    pub requested_debt: i128,
    pub allocated_debt: i128,
    pub redeemed_debt: i128,
    pub collateral_sent: i128,
    pub collateral_fee: i128,
    /// Number of branches that canceled a non-zero amount of debt. Branches
    /// inspected without filling any debt are intentionally not counted.
    pub branches_used: u32,
}

/// Cursor returned by a bounded all-branch minting-policy invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllBranchesBatchResult {
    pub branches_processed: u32,
    pub next_index: u32,
    /// True when this slice reached the current end of the token list. It does
    /// not prove that a caller started at zero or that earlier branches remain
    /// in the requested state; operators must verify every branch.
    pub end_reached: bool,
}
