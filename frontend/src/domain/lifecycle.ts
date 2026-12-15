export type BranchLifecycle = "active" | "mint_paused" | "shutdown";

export type VaultManageMode =
  | "deposit"
  | "withdraw"
  | "borrow"
  | "repay"
  | "rate"
  | "close";

export type ProtocolAction =
  | "open_vault"
  | "borrow_more"
  | "deposit_collateral"
  | "withdraw_collateral"
  | "repay_debt"
  | "change_rate"
  | "close_vault"
  | "sp_withdraw_claim"
  | "normal_redemption"
  | "urgent_redemption";

export type ActionContext = {
  lifecycle: BranchLifecycle;
  redeemable: boolean;
  isFinalLiveVault: boolean;
  withdrawSafe: boolean;
  spFunded: boolean;
};

export function branchLifecycle(args: {
  mintingDebtAllowed: boolean;
  shutdownTime: bigint;
}): BranchLifecycle {
  if (args.shutdownTime !== 0n) {
    return "shutdown";
  }
  if (!args.mintingDebtAllowed) {
    return "mint_paused";
  }
  return "active";
}

export function branchStatusLabel(lifecycle: BranchLifecycle): "Active" | "mint paused" | "shutdown" {
  if (lifecycle === "active") {
    return "Active";
  }
  if (lifecycle === "mint_paused") {
    return "mint paused";
  }
  return "shutdown";
}

export function isActionAvailable(action: ProtocolAction, ctx: ActionContext): boolean {
  const { lifecycle } = ctx;
  switch (action) {
    case "open_vault":
    case "borrow_more":
      return lifecycle === "active";
    case "deposit_collateral":
    case "repay_debt":
    case "change_rate":
      return lifecycle !== "shutdown";
    case "withdraw_collateral":
      return lifecycle !== "shutdown" && ctx.withdrawSafe;
    case "close_vault":
      if (lifecycle === "shutdown") {
        return true;
      }
      return !ctx.isFinalLiveVault;
    case "sp_withdraw_claim":
      if (lifecycle === "shutdown") {
        return ctx.spFunded;
      }
      return true;
    case "normal_redemption":
      return lifecycle !== "shutdown" && ctx.redeemable;
    case "urgent_redemption":
      return lifecycle === "shutdown";
  }
}

export function actionUnavailableReason(action: ProtocolAction, ctx: ActionContext): string | null {
  if (isActionAvailable(action, ctx)) {
    return null;
  }
  if (action === "urgent_redemption") {
    return "Urgent redemption is only available after shutdown.";
  }
  if (action === "normal_redemption") {
    if (ctx.lifecycle === "shutdown") {
      return "Normal redemption is not available during shutdown.";
    }
    return "This branch is not currently redeemable.";
  }
  if (action === "close_vault" && ctx.isFinalLiveVault && ctx.lifecycle !== "shutdown") {
    return "The final live vault on a live branch cannot be closed.";
  }
  if (action === "withdraw_collateral" && ctx.lifecycle !== "shutdown" && !ctx.withdrawSafe) {
    return "This withdrawal would leave the vault below the required collateral ratio.";
  }
  if (action === "sp_withdraw_claim" && ctx.lifecycle === "shutdown" && !ctx.spFunded) {
    return "Stability Pool withdraw/claim is available in shutdown only when the position is funded.";
  }
  if (ctx.lifecycle === "mint_paused") {
    return "New debt is paused; repayment and safe collateral management remain available.";
  }
  if (ctx.lifecycle === "shutdown") {
    return "Normal vault adjustments are disabled. Use close, funded claims, or urgent redemption where eligible.";
  }
  return "This action is not available in the current branch state.";
}

export function vaultManageModes(status: string, batchManaged = false): VaultManageMode[] {
  if (status === "Zombie") {
    return ["borrow", "close"];
  }
  if (status === "Active") {
    const modes: VaultManageMode[] = ["deposit", "withdraw", "borrow", "repay", "rate", "close"];
    return batchManaged ? modes.filter((mode) => mode !== "rate") : modes;
  }
  return [];
}
