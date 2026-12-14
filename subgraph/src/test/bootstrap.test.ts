import { beforeEach, describe, expect, it, vi } from "vitest";
import { scValToNative } from "@stellar/stellar-base";
import { bootstrapIfNeeded } from "../chain/bootstrap";
import { readEntries } from "../chain/storage";
import { resetStore, table, OWNER, trove } from "./store";
import { ADDRESSES } from "../config";
import { STORAGE_LAYOUTS } from "../config/storage-layouts";
vi.mock("../chain/storage", async original => ({ ...await original<object>(), readEntries: vi.fn() }));
vi.mock("../chain/accounts", () => ({ sampleAccountViews: vi.fn() }));

// [TroveManager, SortedTroves] storage versions the mocked instances report.
const pinned: [number, number] = [ADDRESSES.storageVersions.trove_manager, ADDRESSES.storageVersions.sorted_troves];
let versions: [number, number] = pinned;
let count = 3, missing = 0, largestBatch = 0;
beforeEach(() => {
  resetStore(); versions = pinned; count = 3; missing = 0; largestBatch = 0;
  vi.mocked(readEntries).mockImplementation(async keys => {
    largestBatch = Math.max(largestBatch, keys.length);
    const values = new Map();
    for (const k of keys) {
      const value = k.contractData().key(); let data: unknown;
      if (value.switch().name === "scvLedgerKeyContractInstance") {
        // Distinguish the second (SortedTroves) instance in the two-key request.
        data = { NextTroveId: count + 1, StorageVersion: versions[keys.indexOf(k) === 0 ? 0 : 1] };
      } else {
        const [name, id] = scValToNative(value);
        if (id === missing) continue;
        if (name === "Trove") data = trove({ id, status: [id === 2 ? "ClosedByOwner" : "Active"] });
        if (name === "Owner" && id !== 2) data = OWNER;
        if (name === "Node" && id !== 2) data = { annual_rate: 1_000_000_000_000n, previous: null, next: null };
      }
      if (data !== undefined) values.set(k.toXDR("base64"), data);
    }
    return { ledger: 1000, values };
  });
});
describe("live discovery", () => {
  it("indexes a closed trove without owner_of or a live NFT", async () => {
    await bootstrapIfNeeded(100);
    expect(table("TroveObservation").size).toBe(3);
    expect(table("TroveObservation").get("0:2").owner).toBeUndefined();
    expect(table("IndexerState").get("global").discoveryComplete).toBe(true);
    expect(table("Trove").size).toBe(0); expect(table("BorrowerInfo").size).toBe(0);
  });
  // Every known layout and every mix of them, except the one pinned in the address book.
  const others = Object.values(STORAGE_LAYOUTS).flatMap(a => Object.values(STORAGE_LAYOUTS)
    .map(b => [a.trove_manager, b.sorted_troves] as [number, number]))
    .filter(([tm, sorted]) => tm !== pinned[0] || sorted !== pinned[1]);
  it.each(others)("rejects storage versions %i/%i that differ from the pinned layout", async (tm, sorted) => {
    versions = [tm, sorted]; await bootstrapIfNeeded(100);
    expect(table("IndexerState").get("global").discoveryComplete).toBe(false);
    expect(table("IndexerState").get("global").lastError).toMatch(/Unsupported or archived/);
    expect(table("TroveObservation").size).toBe(0);
  });
  it("retries partial pages without duplicate records or counters", async () => {
    missing = 3; await bootstrapIfNeeded(100);
    expect(table("IndexerState").get("global").discoveryComplete).toBe(false);
    expect(table("IndexerState").get("global").nextScanId).toBe(1);
    missing = 0; table("IndexerState").get("global").nextAttemptAt = new Date(0);
    await bootstrapIfNeeded(101);
    expect(table("TroveObservation").size).toBe(3); expect(table("BorrowerInfo").size).toBe(0);
  });
  it("resumes through 10,000 allocated IDs without a 5,000 cutoff", async () => {
    count = 10_000;
    for (let n = 0; n < 313; n++) await bootstrapIfNeeded(n + 1);
    expect(table("TroveObservation").size).toBe(10_000);
    expect(table("IndexerState").get("global").discoveryComplete).toBe(true);
    expect(largestBatch).toBeLessThanOrEqual(200);
  }, 60_000); // Scale test: allow shared/CI hosts without relaxing normal tests.
});
