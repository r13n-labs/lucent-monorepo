import { afterEach, describe, expect, it, vi } from "vitest";

import type { SanitizedDeployment } from "@/config/types.ts";

const viewMethod = vi.fn();

vi.mock("./clients.ts", () => ({ viewMethod }));
vi.mock("./indexer-ordering.ts", () => ({
  fetchIndexedOrderingHint: vi.fn().mockRejectedValue(new Error("indexer unavailable")),
}));

const config = {
  contracts: { sorted_troves: "SORTED", trove_manager: "TROVE_MANAGER" },
} as SanitizedDeployment;

describe("fetchOpenVaultOrderingHint", () => {
  afterEach(() => {
    viewMethod.mockReset();
  });

  it("accepts tail reinsertion when the excluded tail is removed before hinting", async () => {
    const { fetchOpenVaultOrderingHint } = await import("./ordering-hint-rpc.ts");
    viewMethod.mockImplementation(async (_config, contract, method, args) => {
      if (contract === "SORTED" && method === "head") return 1;
      if (contract === "SORTED" && method === "tail") return 9;
      if (contract === "SORTED" && method === "next" && args.trove_id === 1) return 9;
      if (contract === "SORTED" && method === "next" && args.trove_id === 9) return null;
      if (contract === "TROVE_MANAGER" && method === "latest_trove") {
        return { trove: { annual_interest_rate: args.trove_id === 1 ? 5n : 7n, batch_manager: null } };
      }
      throw new Error(`unexpected ${contract}.${method}`);
    });

    await expect(
      fetchOpenVaultOrderingHint(config, 8n, { excludeId: 9, insertId: 9 }),
    ).resolves.toEqual({ previous_id: 1, next_id: undefined });
  });
});

