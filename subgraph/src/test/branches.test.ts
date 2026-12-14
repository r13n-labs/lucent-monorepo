import { beforeEach, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-base";
import { handleEvent } from "../mappings/event";
import { branchIdFor, registerBranchContract } from "../mappings/common";
import { event, resetStore, table, trove } from "./store";
beforeEach(() => { resetStore(); vi.stubGlobal("createDynamicDatasource", vi.fn()); });
const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
it("routes a newly activated branch through persisted addresses and deduplicates templates", async () => {
  const roles = ["trove_manager", "trove_nft", "stability_pool", "borrower_operations", "active_pool", "branch_manager"];
  const branch = Object.fromEntries(roles.map((role, n) => [role, contract(n + 1)]));
  const token = contract(7);
  await handleEvent(event("collateral_registry", ["branch", "activated", token], { index: 1, branch }));
  expect(await branchIdFor(branch.trove_manager)).toBe(token);
  expect(createDynamicDatasource).toHaveBeenCalledTimes(6);
  await registerBranchContract(branch.trove_manager, token, "trove_manager");
  expect(createDynamicDatasource).toHaveBeenCalledTimes(6);
  const update = { ...event("trove_manager", ["trove", "updated", 1], { trove: trove() }) as object,
    contractId: branch.trove_manager };
  await handleEvent(update as never);
  expect(table("Trove").get("1:1").branchId).toBe(token);
  expect(table("Trove").has("0:1")).toBe(false);
});
it("rejects a contract being reassigned to another branch", async () => {
  await registerBranchContract(contract(1), contract(7), "trove_manager");
  await expect(registerBranchContract(contract(1), contract(8), "trove_manager")).rejects.toThrow("another branch");
});
