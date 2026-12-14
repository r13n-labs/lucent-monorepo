import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../config", async importOriginal => ({
  ...await importOriginal<typeof import("../config")>(), HISTORY_MODE: "partialHistory",
}));
import { handleEvent } from "../mappings/event";
import { event, OWNER, resetStore, table, UNIT } from "./store";
beforeEach(resetStore);
it("does not add an unknown depositor's existing balance to an observed pool total", async () => {
  await handleEvent(event("stability_pool", ["stability_pool", "offset"], {
    debt: UNIT, total_deposits: 100n * UNIT, product: 50_000_000_000_000n, scale: 0n,
  }));
  await handleEvent(event("stability_pool", ["stability_pool", "deposit", OWNER], { deposit: 10n * UNIT }));
  expect(table("StabilityPool").get("0").totalDeposits).toBeUndefined();
  expect(table("StabilityPool").get("0").historyComplete).toBe(false);
});
