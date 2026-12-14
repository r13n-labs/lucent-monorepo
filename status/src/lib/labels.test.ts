import { describe, expect, it } from "vitest";
import { checkLabel, groupOf } from "./labels.ts";

describe("check labels", () => {
  it("maps known keys", () => {
    expect(checkLabel("risk:xlm:sp-coverage")).toBe("XLM · Stability pool coverage");
    expect(checkLabel("risk:xlm:collateral-ratio")).toBe("XLM · Collateral ratio");
    expect(checkLabel("rpc:0")).toBe("RPC endpoint 1");
    expect(checkLabel("rpc:2")).toBe("RPC endpoint 3");
    expect(checkLabel("oracle:xlm")).toBe("XLM · Price oracle");
    expect(checkLabel("oracle:xlm:primary")).toBe("XLM · Primary price source");
    expect(checkLabel("oracle:xlm:secondary")).toBe("XLM · Secondary price source");
    expect(checkLabel("oracle:xlm:tertiary")).toBe("oracle:xlm:tertiary");
    expect(checkLabel("events:liquidations")).toBe("Liquidation events feed");
    expect(checkLabel("bot:coverage")).toBe("Keeper coverage");
    expect(checkLabel("bot:liquidator")).toBe("Keeper · liquidator");
    expect(checkLabel("indexer")).toBe("Indexer");
    expect(checkLabel("transactions")).toBe("Failed-transaction watch");
  });
  it("falls back to the raw key for unknown or odd keys", () => {
    expect(checkLabel("brand-new:check:thing")).toBe("brand-new:check:thing");
    expect(checkLabel("risk:xlm:new-metric")).toBe("risk:xlm:new-metric");
    expect(checkLabel("rpc:abc")).toBe("rpc:abc");
    expect(checkLabel("")).toBe("");
    expect(checkLabel("__proto__")).toBe("__proto__");
    expect(checkLabel("events:__proto__")).toBe("events:__proto__");
  });
  it("groups by category with an events: key override and an unknown fallback", () => {
    expect(groupOf({ key: "rpc:0", category: "rpc" })).toBe("network");
    expect(groupOf({ key: "transactions", category: "transactions" })).toBe("network");
    expect(groupOf({ key: "bot:coverage", category: "bots" })).toBe("keepers");
    expect(groupOf({ key: "events:admin", category: "admin" })).toBe("events");
    expect(groupOf({ key: "events:new", category: "whatever" })).toBe("events");
    expect(groupOf({ key: "x", category: "future" })).toBe("other");
  });
});
