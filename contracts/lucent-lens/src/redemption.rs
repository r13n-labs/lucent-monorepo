//! The redemption keeper's quote-input snapshot of the whole registry.
use protocol_shared::troves::TroveStatus;
use soroban_sdk::{contracttype, Address, Env, Vec};

use crate::{
    interfaces::{BranchManagerView, RegistryView, SortedTrovesView, TroveManagerView},
    reads::{
        outcome, Outcome, ReadAddress, ReadAddresses, ReadBool, ReadBranch, ReadI128,
        ReadLatestTrove, ReadOptionU32, ReadRedemptionState, ReadU32, FAILED_HOST,
    },
};

/// Hard bounds on the work one view may do; the caller's arguments are bounded
/// (and a clamped walk says so) instead of being allowed to ask for more than
/// one transaction can pay for.
///
/// Measured on the optimized Wasm of the production protocol (see
/// `tools/mainnet-fork-tests`): a one-branch view costs about 24M instructions
/// and 8 MB of memory, and each extra branch adds more than the last because the
/// registry's rate preview re-reads every branch (1, 2, 3 branches: 24M, 51M,
/// 85M instructions; 8, 16, 24 MB). Mainnet's limits are 400M instructions and
/// 40 MiB. Each trove walked adds about 2M instructions and 0.5 MB.
pub const MAX_BRANCHES: u32 = 5;
pub const MAX_TARGETS: u32 = 16;

/// The deployment's addresses for one branch; the registry's own record of the
/// branch is read and returned so the keeper can compare it with these.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionTargets {
    pub token: Address,
    pub branch_manager: Address,
    pub trove_manager: Address,
    pub sorted_troves: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TroveRead {
    pub trove_id: u32,
    pub trove: ReadLatestTrove,
}

/// How the walk down the redemption order ended.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WalkEnd {
    /// The order ended: the last returned trove has no successor.
    Complete,
    /// `max_targets` troves were returned and more follow.
    Truncated,
    /// A sub-read failed; the troves before it are in `targets`.
    Failed(u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionBranchView {
    pub token: Address,
    pub registered: ReadBranch,
    pub active: ReadBool,
    pub state: ReadRedemptionState,
    /// Read only when `state` read as redeemable, as the keeper reads it.
    pub redemption_price: ReadI128,
    pub last_zombie_trove: ReadOptionU32,
    pub head: ReadOptionU32,
    /// Latest troves from the redemption start (zombie first, else head),
    /// following the redemption order. No eligibility or amount cut-off is
    /// applied: the keeper applies its own and, if it needs more troves than
    /// returned, reads on directly.
    pub targets: Vec<TroveRead>,
    pub walk_end: WalkEnd,
    /// Read only for a branch that takes part in a non-zero allocation.
    pub rate_preview: ReadI128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionView {
    pub lens_version: u32,
    pub ledger_sequence: u32,
    pub ledger_timestamp: u64,
    pub registry_version: ReadU32,
    pub star_usd: ReadAddress,
    pub tokens: ReadAddresses,
    pub base_rate: ReadI128,
    pub decayed_base_rate: ReadI128,
    pub iteration_limit: ReadU32,
    /// The total debt the redemption would allocate, derived from the branch
    /// states by the registry's own rule. The keeper recomputes it and
    /// distrusts the view if the two disagree.
    pub allocated_debt: ReadI128,
    pub branches: Vec<RedemptionBranchView>,
}

fn clamp(requested: u32, cap: u32) -> u32 {
    if requested > cap {
        cap
    } else {
        requested
    }
}

fn walk(
    env: &Env,
    troves: &TroveManagerView,
    sorted: &SortedTrovesView,
    last_zombie: &Outcome<Option<u32>>,
    head: &Outcome<Option<u32>>,
    max_targets: u32,
) -> (Vec<TroveRead>, WalkEnd) {
    let mut targets: Vec<TroveRead> = Vec::new(env);
    let head_id = match head {
        Ok(value) => *value,
        Err(code) => return (targets, WalkEnd::Failed(*code)),
    };
    let mut current = match last_zombie {
        Ok(Some(id)) => Some(*id),
        Ok(None) => head_id,
        Err(code) => return (targets, WalkEnd::Failed(*code)),
    };
    while let Some(trove_id) = current {
        if targets.len() >= max_targets {
            return (targets, WalkEnd::Truncated);
        }
        let latest = match outcome(troves.try_latest_trove(&trove_id)) {
            Ok(value) => value,
            Err(code) => {
                targets.push_back(TroveRead {
                    trove_id,
                    trove: ReadLatestTrove::Failed(code),
                });
                return (targets, WalkEnd::Failed(code));
            }
        };
        let zombie = latest.trove.status == TroveStatus::Zombie;
        targets.push_back(TroveRead {
            trove_id,
            trove: ReadLatestTrove::Ok(latest),
        });
        current = if zombie {
            head_id
        } else {
            match outcome(sorted.try_next(&trove_id)) {
                Ok(next) => next,
                Err(code) => return (targets, WalkEnd::Failed(code)),
            }
        };
    }
    (targets, WalkEnd::Complete)
}

pub fn view(
    env: &Env,
    registry: &Address,
    branches: &Vec<RedemptionTargets>,
    requested_debt: i128,
    max_targets: u32,
) -> Result<RedemptionView, crate::Error> {
    if branches.len() > MAX_BRANCHES {
        return Err(crate::Error::TooManyBranches);
    }
    let max_targets = clamp(max_targets, MAX_TARGETS);
    let registry_view = RegistryView::new(env, registry);

    // Pass one: everything a branch exposes without knowing the allocation.
    let mut drafts: Vec<RedemptionBranchView> = Vec::new(env);
    // Allocation inputs, kept as plain outcomes so a failed state can never
    // be mistaken for "not redeemable".
    let mut weights_known = true;
    let mut allocation_code = FAILED_HOST;
    let mut total_unbacked: i128 = 0;
    let mut total_redeemable: i128 = 0;
    let mut eligible: Vec<bool> = Vec::new(env);

    for targets in branches.iter() {
        let branch = BranchManagerView::new(env, &targets.branch_manager);
        let troves = TroveManagerView::new(env, &targets.trove_manager);
        let sorted = SortedTrovesView::new(env, &targets.sorted_troves);

        let registered = outcome(registry_view.try_get_branch(&targets.token));
        let active = outcome(registry_view.try_is_branch_active(&targets.token));
        let state = outcome(branch.try_redemption_state());
        let redemption_price = match &state {
            Ok(value) if value.redeemable => ReadI128::from(outcome(branch.try_redemption_price())),
            _ => ReadI128::Skipped,
        };
        let last_zombie = outcome(troves.try_last_zombie_trove());
        let head = outcome(sorted.try_head());
        let (walked, walk_end) = walk(env, &troves, &sorted, &last_zombie, &head, max_targets);

        let mut takes_part = false;
        match (&active, &state) {
            (Ok(active), Ok(state)) => {
                if *active && state.redeemable && state.total_debt > 0 {
                    takes_part = true;
                    match total_redeemable.checked_add(state.total_debt) {
                        Some(sum) => total_redeemable = sum,
                        None => {
                            weights_known = false;
                            allocation_code = FAILED_HOST;
                        }
                    }
                    match total_unbacked.checked_add(state.unbacked_debt) {
                        Some(sum) => total_unbacked = sum,
                        None => {
                            weights_known = false;
                            allocation_code = FAILED_HOST;
                        }
                    }
                }
            }
            (Err(code), _) | (_, Err(code)) => {
                weights_known = false;
                allocation_code = *code;
            }
        }
        eligible.push_back(takes_part);

        drafts.push_back(RedemptionBranchView {
            token: targets.token.clone(),
            registered: registered.into(),
            active: active.into(),
            state: state.into(),
            redemption_price,
            last_zombie_trove: last_zombie.into(),
            head: head.into(),
            targets: walked,
            walk_end,
            rate_preview: ReadI128::Skipped,
        });
    }

    // The registry's rule: while any participating branch has unbacked debt,
    // redemptions draw on unbacked debt only, capped by it; otherwise on all
    // redeemable debt.
    let allocated: Outcome<i128> = if !weights_known {
        Err(allocation_code)
    } else if requested_debt <= 0 {
        Ok(0)
    } else if total_unbacked > 0 {
        Ok(if requested_debt < total_unbacked {
            requested_debt
        } else {
            total_unbacked
        })
    } else if total_redeemable > 0 {
        Ok(requested_debt)
    } else {
        Ok(0)
    };

    // Pass two: the rate at the allocated amount, for participating branches.
    let mut finished: Vec<RedemptionBranchView> = Vec::new(env);
    for (index, mut draft) in drafts.iter().enumerate() {
        if let (Ok(amount), Some(true)) = (&allocated, eligible.get(index as u32)) {
            if *amount > 0 {
                draft.rate_preview = ReadI128::from(outcome(
                    registry_view.try_preview_branch_redemption_rate(&draft.token, amount),
                ));
            }
        }
        finished.push_back(draft);
    }

    Ok(RedemptionView {
        lens_version: crate::LENS_VERSION,
        ledger_sequence: env.ledger().sequence(),
        ledger_timestamp: env.ledger().timestamp(),
        registry_version: outcome(registry_view.try_version()).into(),
        star_usd: outcome(registry_view.try_star_usd()).into(),
        tokens: outcome(registry_view.try_get_tokens()).into(),
        base_rate: outcome(registry_view.try_base_rate()).into(),
        decayed_base_rate: outcome(registry_view.try_decayed_base_rate()).into(),
        iteration_limit: outcome(registry_view.try_redemption_iteration_limit()).into(),
        allocated_debt: allocated.into(),
        branches: finished,
    })
}
