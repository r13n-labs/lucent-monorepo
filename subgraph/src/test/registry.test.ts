import { beforeEach, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-base";
import { ADDRESSES, PRIMARY_BRANCH_ID } from "../config";
import { discoverRegistry } from "../chain/registry";
import { readEntries } from "../chain/storage";
import { resetStore, table } from "./store";
import { STORAGE_LAYOUTS } from "../config/storage-layouts";
vi.mock("../chain/storage", async original => ({ ...await original<object>(), readEntries: vi.fn() }));
beforeEach(() => { resetStore(); vi.stubGlobal("createDynamicDatasource", vi.fn()); });
it("discovers all bounded registry branches even when their activation events are unavailable", async () => {
  const token = StrKey.encodeContract(Buffer.alloc(32, 42));
  const roles = ["trove_manager", "trove_nft", "stability_pool", "borrower_operations", "active_pool", "branch_manager"];
  const second = Object.fromEntries(roles.map((r, i) => [r, StrKey.encodeContract(Buffer.alloc(32, i + 10))]));
  vi.mocked(readEntries).mockImplementation(async keys => ({ ledger: 100,
    values: new Map([[keys[0].toXDR("base64"), { StorageVersion: ADDRESSES.storageVersions.collateral_registry, Tokens: [PRIMARY_BRANCH_ID, token],
      [JSON.stringify(["Branch", PRIMARY_BRANCH_ID])]: ADDRESSES.contracts,
      [JSON.stringify(["Branch", token])]: second }]]) }));
  await discoverRegistry();
  expect(table("Branch").get(token).index).toBe(1);
  expect(table("Branch").get(token).historyComplete).toBe(false);
  expect(table("BranchContract").get(second.trove_manager).branchId).toBe(token);
  expect(createDynamicDatasource).toHaveBeenCalledTimes(6);
  await discoverRegistry();
  expect(createDynamicDatasource).toHaveBeenCalledTimes(6);
});
it("records unreadable registry storage as an error, not complete discovery", async () => {
  vi.mocked(readEntries).mockResolvedValue({ ledger: 100, values: new Map() });
  await discoverRegistry();
  const row = table("ContractObservation").get(`${ADDRESSES.contracts.collateral_registry}:branch_discovery`);
  expect(row.error).toContain("Unsupported/archived");
  expect(row.observedLedger).toBeUndefined();
});

const otherRegistryVersions = [...new Set([2, ...Object.values(STORAGE_LAYOUTS).map(l => l.collateral_registry)])]
  .filter(v => v !== ADDRESSES.storageVersions.collateral_registry);
it.each(otherRegistryVersions)("rejects registry storage version %i, which is not the pinned one", async (version) => {
  vi.mocked(readEntries).mockImplementation(async keys => ({ ledger: 100,
    values: new Map([[keys[0].toXDR("base64"), { StorageVersion: version, Tokens: [PRIMARY_BRANCH_ID] }]]) }));
  await discoverRegistry();
  expect(table("ContractObservation").get(`${ADDRESSES.contracts.collateral_registry}:branch_discovery`).error).toMatch(/Unsupported/);
});
