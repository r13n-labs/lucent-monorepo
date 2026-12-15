import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../config", async importOriginal => ({
  ...await importOriginal<typeof import("../config")>(), HISTORY_MODE: "fullReplay",
}));
import { handleEvent } from "../index";
const handleSpDepositChanged = handleEvent, handleSpOffsetApplied = handleEvent,
  handleTroveUpdated = handleEvent, handleBatchManagerRegistered = handleEvent,
  handleBatchMembershipChanged = handleEvent;
import { event, OWNER, resetStore, table, trove, UNIT } from "./store";

beforeEach(resetStore);
describe("accounting regressions", () => {
  it("does not subtract liquidation losses a second time on withdrawal", async () => {
    await handleSpDepositChanged(event("stability_pool", ["stability_pool", "deposit", OWNER], { deposit: 100n * UNIT }));
    await handleSpOffsetApplied(event("stability_pool", ["stability_pool", "offset"], {
      debt: 50n * UNIT, total_deposits: 50n * UNIT, product: 50_000_000_000_000n, scale: 0n,
    }));
    await handleSpDepositChanged(event("stability_pool", ["stability_pool", "deposit", OWNER], { deposit: 0n }));
    expect(table("StabilityPool").get("0").totalDeposits).toBe(0n);
  });
  it("keeps an unknown pool total when a returning depositor reloads it from storage", async () => {
    await handleSpDepositChanged(event("stability_pool", ["stability_pool", "deposit", OWNER], { deposit: 100n * UNIT }));
    await handleSpDepositChanged(event("stability_pool", ["stability_pool", "deposit", OWNER], { deposit: 0n }));
    // Postgres returns NULL, not undefined, for a partial-history total.
    table("StabilityPool").get("0").totalDeposits = null;
    await handleSpDepositChanged(event("stability_pool", ["stability_pool", "deposit", OWNER], { deposit: 500n * UNIT }));
    expect(table("StabilityPool").get("0").totalDeposits ?? null).toBeNull();
    expect(table("StabilityPool").get("0").depositorCount).toBe(1);
  });
  it("applies a repeated event only once", async () => {
    const e = event("stability_pool", ["stability_pool", "offset"], {
      debt: UNIT, total_deposits: UNIT, product: 50_000_000_000_000n, scale: 0n, collateral: UNIT,
    });
    await handleSpOffsetApplied(e); await handleSpOffsetApplied(e);
    expect(table("StabilityPool").get("0").collateralBalance).toBe(UNIT);
  });
  it("does not invent historical economics for the first batch member", async () => {
    await handleBatchManagerRegistered(event("borrower_operations", ["interest", "batch_manager", OWNER], {}));
    await handleTroveUpdated(event("trove_manager", ["trove", "updated", 1], { trove: trove({
      batch_manager: OWNER, batch_debt_shares: 100n * UNIT, debt: 0n, annual_interest_rate: 0n,
    }) }));
    expect(table("Trove").get("0:1").debt).toBeUndefined();
    expect(table("Trove").get("0:1").annualInterestRate).toBeUndefined();
  });
  it("removes the previous unbatched bracket when joining", async () => {
    await handleTroveUpdated(event("trove_manager", ["trove", "updated", 1], { trove: trove() }));
    await handleTroveUpdated(event("trove_manager", ["trove", "updated", 1], { trove: trove({
      batch_manager: OWNER, batch_debt_shares: 100n * UNIT, debt: 0n, annual_interest_rate: 0n,
    }) }));
    await handleBatchMembershipChanged(event("borrower_operations", ["interest", "batch_membership", 1], { old_manager: null, new_manager: OWNER }));
    const bracket = table("InterestRateBracket").get("0:1000000000000");
    expect(bracket.totalDebt).toBe(0n); expect(bracket.troveCount).toBe(0);
  });
});
