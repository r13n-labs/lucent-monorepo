import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../config", async original => ({ ...await original<typeof import("../config")>(), HISTORY_MODE: "fullReplay" }));
import { ADDRESSES } from "../config";
import { ContractObservation } from "../types";
import { handleEnsureBootstrap, reconcileCompletedLedger } from "../mappings/periodic";
import { resetStore, table } from "./store";
beforeEach(resetStore);
const block = { sequence: 100, closed_at: "2026-01-01T01:00:00Z" } as never;
async function observations(ledger = 99) {
  for (const [contract, method] of [[ADDRESSES.contracts.active_pool, "accounted_collateral"],
    [ADDRESSES.contracts.stability_pool, "total_deposits"], [ADDRESSES.contracts.stability_pool, "collateral_balance"]]) {
    await ContractObservation.create({ id: `${contract}:${method}`, contract, method, value: '"0"', observedLedger: ledger, observedAt: new Date() }).save();
  }
}
it("passes only equivalent values at the completed event ledger", async () => {
  await observations(); await reconcileCompletedLedger(block);
  expect(table("ReconcileCheck").get("0:99").outcome).toBe("passed");
});
it("does not compare different ledgers or report missing evidence as success", async () => {
  await observations(98); await reconcileCompletedLedger({ sequence: 102, closed_at: "2026-01-01T01:00:00Z" } as never);
  expect(table("ReconcileCheck").get("0:101").outcome).toBe("incomplete");
});
it("records drift without overwriting the event projection", async () => {
  await observations();
  table("ContractObservation").get(`${ADDRESSES.contracts.active_pool}:accounted_collateral`).value = '"42"';
  await reconcileCompletedLedger(block);
  expect(table("ReconcileCheck").get("0:99").outcome).toBe("drifted");
  expect(table("Branch").get(ADDRESSES.assets.nativeXlmSac).activeCollateral).toBe(0n);
});
it("records read failures even when an old value is retained", async () => {
  await observations();
  table("ContractObservation").get(`${ADDRESSES.contracts.active_pool}:accounted_collateral`).error = "timeout";
  await reconcileCompletedLedger(block);
  expect(table("ReconcileCheck").get("0:99").outcome).toBe("failed");
});
it("finalizes the previous UTC hour once, before current-ledger events", async () => {
  await handleEnsureBootstrap({ sequence: 99, closed_at: "2026-01-01T00:59:59Z" } as never);
  await handleEnsureBootstrap(block);
  await handleEnsureBootstrap({ sequence: 101, closed_at: "2026-01-01T01:00:05Z" } as never);
  const rows = [...table("BranchHourStat").values()];
  expect(rows).toHaveLength(1); expect(rows[0].ledger).toBe(99);
  expect(rows[0].timestamp.toISOString()).toBe("2026-01-01T00:00:00.000Z");
});
