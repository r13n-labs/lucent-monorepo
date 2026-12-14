import { beforeEach, expect, it, vi } from "vitest";
import { sampleAccountViews } from "../chain/accounts";
import { sampleView } from "../chain/views";
import { resetStore, table } from "./store";
vi.mock("../chain/views", () => ({ sampleView: vi.fn() }));
beforeEach(resetStore);
const task = { contract: "pool", method: "depositor", argument: "wallet", args: [] };
it("keeps actual account-read ledgers and does not overwrite a good value with zero on failure", async () => {
  vi.mocked(sampleView).mockResolvedValue({ value: { compounded_deposit: 12n }, ledger: 123 });
  await sampleAccountViews([task], 1, Date.now() + 1000);
  expect(table("ContractObservation").get("pool:depositor:wallet").observedLedger).toBe(123);
  vi.mocked(sampleView).mockRejectedValue(new Error("archived"));
  await sampleAccountViews([task], 2, Date.now() + 1000);
  const row = table("ContractObservation").get("pool:depositor:wallet");
  expect(row.value).toBe('{"compounded_deposit":"12"}'); expect(row.error).toContain("archived");
});
it("does not start optional reads after their time budget", async () => {
  vi.mocked(sampleView).mockClear();
  await sampleAccountViews([task], 1, Date.now() - 1);
  expect(sampleView).not.toHaveBeenCalled();
});
