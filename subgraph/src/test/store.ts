import { vi } from "vitest";
import { nativeToScVal } from "@stellar/stellar-base";
import { ADDRESSES } from "../config";

// Real generated entities against a detached, in-memory SubQuery store.
export const tables = new Map<string, Map<string, any>>();
export function table(name: string): Map<string, any> {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
}
export function resetStore(): void {
  tables.clear();
  vi.stubGlobal("logger", { info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  vi.stubGlobal("store", {
    get: async (name: string, id: string) => structuredClone(table(name).get(id)),
    set: async (name: string, id: string, row: unknown) => table(name).set(id, structuredClone(row)),
    remove: async (name: string, id: string) => table(name).delete(id),
    getByFields: async (name: string, filters: any[], options: any) => {
      if (options.limit > 100) throw new Error("query limit exceeded");
      let rows = [...table(name).values()].filter(row => filters.every(([key, op, value]) =>
        op === "=" ? row[key] === value : op === "in" ? value.includes(row[key]) : row[key] !== value));
      if (options.orderBy) rows.sort((a, b) => (a[options.orderBy] > b[options.orderBy] ? 1 : -1) * (options.orderDirection === "DESC" ? -1 : 1));
      return structuredClone(rows.slice(options.offset ?? 0, (options.offset ?? 0) + options.limit));
    },
  });
}

export const OWNER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
export const UNIT = 10_000_000n;
let sequence = 100;
export function event(contract: keyof typeof ADDRESSES.contracts, topics: unknown[], data: unknown) {
  sequence += 1;
  return {
    contractId: ADDRESSES.contracts[contract],
    topic: topics.map(value => nativeToScVal(value)), value: nativeToScVal(data),
    ledger: { sequence, closed_at: "2026-09-06T06:00:00Z" },
    txHash: "fixture", id: `fixture-${sequence}`,
  } as never;
}
export function trove(overrides: Record<string, unknown> = {}) {
  return { id: 1, status: ["Active"], collateral: 1000n * UNIT, debt: 100n * UNIT,
    annual_interest_rate: 1_000_000_000_000n, batch_manager: null, batch_debt_shares: 0n,
    ...overrides };
}
