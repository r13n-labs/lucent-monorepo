import { describe, expect, it } from "vitest";

import {
  branchLifecycle,
  isActionAvailable,
  vaultManageModes,
  type ActionContext,
} from "./lifecycle.ts";

const active: ActionContext = {
  lifecycle: "active",
  redeemable: true,
  isFinalLiveVault: false,
  withdrawSafe: true,
  spFunded: true,
};

describe("lifecycle action availability", () => {
  it("derives mint paused vs shutdown from contract flags", () => {
    expect(branchLifecycle({ mintingDebtAllowed: true, shutdownTime: 0n })).toBe("active");
    expect(branchLifecycle({ mintingDebtAllowed: false, shutdownTime: 0n })).toBe(
      "mint_paused",
    );
    expect(branchLifecycle({ mintingDebtAllowed: false, shutdownTime: 1n })).toBe(
      "shutdown",
    );
  });

  it("blocks opening and borrowing when minting is paused", () => {
    const paused = { ...active, lifecycle: "mint_paused" as const };
    expect(isActionAvailable("open_vault", paused)).toBe(false);
    expect(isActionAvailable("borrow_more", paused)).toBe(false);
    expect(isActionAvailable("deposit_collateral", paused)).toBe(true);
    expect(isActionAvailable("repay_debt", paused)).toBe(true);
    expect(isActionAvailable("close_vault", paused)).toBe(true);
  });

  it("disables normal redemption and adjustments during shutdown", () => {
    const shutdown = { ...active, lifecycle: "shutdown" as const };
    expect(isActionAvailable("open_vault", shutdown)).toBe(false);
    expect(isActionAvailable("deposit_collateral", shutdown)).toBe(false);
    expect(isActionAvailable("normal_redemption", shutdown)).toBe(false);
    expect(isActionAvailable("urgent_redemption", shutdown)).toBe(true);
    expect(isActionAvailable("close_vault", shutdown)).toBe(true);
    expect(isActionAvailable("sp_withdraw_claim", shutdown)).toBe(true);
  });

  it("keeps the final live-vault close rule on a live branch", () => {
    expect(
      isActionAvailable("close_vault", { ...active, isFinalLiveVault: true }),
    ).toBe(false);
    expect(
      isActionAvailable("close_vault", {
        ...active,
        lifecycle: "shutdown",
        isFinalLiveVault: true,
      }),
    ).toBe(true);
  });

  it("allows normal redemption only when the branch is redeemable", () => {
    expect(isActionAvailable("normal_redemption", { ...active, redeemable: false })).toBe(
      false,
    );
    expect(isActionAvailable("normal_redemption", active)).toBe(true);
  });
});

describe("vaultManageModes", () => {
  it("keeps borrow-to-restore and close-when-funded on zombie vaults", () => {
    const zombie = vaultManageModes("Zombie");
    expect(zombie).toContain("borrow");
    expect(zombie).toContain("close");
    expect(zombie).not.toContain("deposit");
    expect(zombie).not.toContain("withdraw");
    expect(zombie).not.toContain("repay");
    expect(zombie).not.toContain("rate");
    expect(vaultManageModes("Active")).toEqual([
      "deposit",
      "withdraw",
      "borrow",
      "repay",
      "rate",
      "close",
    ]);
    expect(vaultManageModes("ClosedByOwner")).toEqual([]);
  });
});
