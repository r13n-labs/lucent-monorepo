import { beforeEach, describe, expect, it } from "vitest";
import { handleEvent } from "../mappings/event";
import { branchIdFor } from "../mappings/common";
import { event, resetStore, table } from "./store";

beforeEach(resetStore);
describe("contract-role routing", () => {
  it.each(["price_feed", "oracle"])("routes %s quotes and branch failures", async (topic) => {
    await handleEvent(event("price_feed", [topic, "price_accepted"], { price: { price: 100n, updated_at: 123n } }));
    expect([...table("PriceFeedPrice").values()][0].price).toBe(100n);
    await handleEvent(event("branch_manager", ["branch", `${topic}_failure`], { timestamp: 124n, shutdown_price: 100n }));
    expect([...table("Branch").values()][0].shutdownAt).toBe(124n);
  });

  it("does not let another configured contract mutate the active pool", async () => {
    await handleEvent(event("sorted_troves", ["debt", "increased"], { amount: 100n }));
    expect(table("Branch").size).toBe(0);
    expect(table("ProtocolEvent").size).toBe(1);
  });
  it("rejects unknown branch contracts instead of using XLM", async () => {
    await expect(branchIdFor("unregistered")).rejects.toThrow("Unregistered");
  });
});
