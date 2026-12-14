import { resolve } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { RATE_SCALE } from "../src/redemption/domain/routing.js";
import { redemptionExecutionBlockers } from "../src/redemption/services/readiness.js";
import { StellarRedemptionReader } from "../src/redemption/stellar/redemption-reader.js";
import type { RpcEndpoint, RpcPool } from "../src/shared/stellar/rpc-pool.js";

const clients = vi.hoisted(() => ({ registry: {}, branch: {}, troves: {}, sorted: {} }));
vi.mock("../src/shared/stellar/generated/collateral_registry/src/index.js", () => ({
  Client: function () {
    return clients.registry;
  },
}));
vi.mock("@stellar/stellar-sdk/contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@stellar/stellar-sdk/contract")>()),
  Client: { fromWasmHash: async () => clients.branch },
}));
vi.mock("../src/shared/stellar/generated/trove_manager/src/index.js", () => ({
  Client: function () {
    return clients.troves;
  },
}));
vi.mock("../src/shared/stellar/generated/sorted_troves/src/index.js", () => ({
  Client: function () {
    return clients.sorted;
  },
}));
afterEach(() => vi.restoreAllMocks());

const ok = (value: unknown) => ({ result: { isErr: () => false, unwrap: () => value } });

function setup() {
  const { deployment } = loadRedemptionConfig({
    LUCENT_ENV: "testnet",
    LUCENT_RPC_URLS: "https://rpc.example.test",
    LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
    REDEMPTION_VIEWER_PUBLIC_KEY: "GD6LDIZNSF2DBJODH7IUBSJVO6EDBE6VAEENJ3ID3A65LLAU36BWZ4OM",
  });
  const branch = deployment.branches[0]!;
  clients.registry = {
    version: async () => ({ result: 11 }),
    star_usd: async () => ok(deployment.starUsd.sac),
    get_tokens: async () => ({ result: [branch.collateralSac] }),
    base_rate: async () => ok(0n),
    decayed_base_rate: async () => ok(0n),
    redemption_iteration_limit: async () => ({ result: 0xffff_ffff }),
    is_branch_active: async () => ok(true),
    preview_branch_redemption_rate: async () => ok(0n),
    get_branch: async () =>
      ok({
        token: branch.collateralSac,
        branch_manager: branch.contracts.branchManager,
        trove_manager: branch.contracts.troveManager,
        active_pool: branch.contracts.activePool,
        borrower_operations: branch.contracts.borrowerOperations,
        stability_pool: branch.contracts.stabilityPool,
        trove_nft: branch.contracts.troveNft,
      }),
  };
  const redemptionPrice = vi.fn(async () => ok(RATE_SCALE));
  clients.branch = {
    redemption_price: redemptionPrice,
    redemption_state: async () =>
      ok({
        price: RATE_SCALE,
        redeemable: true,
        total_debt: 100n,
        unbacked_debt: 100n,
        redemption_fee_floor: 0n,
      }),
  };
  const latest = vi.fn(async ({ trove_id }: { trove_id: number }) =>
    ok({
      trove: { status: { tag: trove_id === 1 ? "Zombie" : "Active" }, annual_interest_rate: 0n },
      entire_debt: trove_id === 1 ? 0n : 1n,
      entire_collateral: 2n,
    }),
  );
  const next = vi.fn(async ({ trove_id }: { trove_id: number }) => ({ result: trove_id + 1 }));
  clients.troves = { last_zombie_trove: async () => ok(1), latest_trove: latest };
  clients.sorted = { head: async () => ok(2), next };
  const latestLedger = vi.fn(async () => ({ sequence: 10 }));
  const endpoint = {
    url: "http://localhost:8000",
    server: {
      getHealth: async () => ({
        status: "healthy",
        latestLedger: (await latestLedger()).sequence,
      }),
    },
  } as RpcEndpoint;
  const pool = {
    withEndpoint: async (_name: string, run: (rpc: RpcEndpoint) => unknown) => run(endpoint),
  } as RpcPool;
  return {
    reader: new StellarRedemptionReader(deployment, "viewer", pool, {}),
    latest,
    next,
    redemptionPrice,
    latestLedger,
  };
}

it("blocks prices that move between reads and recovers on the next snapshot", async () => {
  const { reader, redemptionPrice, latestLedger } = setup();
  latestLedger.mockResolvedValueOnce({ sequence: 10 }).mockResolvedValue({ sequence: 11 });
  redemptionPrice.mockResolvedValueOnce(ok(RATE_SCALE / 2n));
  const snapshot = await reader.readSnapshot(1n, 2);
  const reason = `${snapshot.branches[0]!.id} prices changed between reads; refresh the snapshot`;
  expect(snapshot.ledgerSpan).toBe(1);
  expect(snapshot.blockedReasons).toEqual([reason]);
  expect(snapshot.projection).toBeNull();
  expect(redemptionExecutionBlockers(snapshot, 0n)).toContain(reason);
  const refreshed = await reader.readSnapshot(1n, 2);
  expect(refreshed.blockedReasons).toEqual([]);
  expect(refreshed.projection?.redeemedDebt).toBe(1n);
});

it.each([
  [undefined, 5n, 6],
  [4, 3n, 4],
])("reads only the needed prefix under limit %s", async (limit, debt, count) => {
  const { reader, latest } = setup();
  const snapshot = await reader.readSnapshot(5n, limit);
  expect(snapshot.blockedReasons).toEqual([]);
  expect(snapshot.projection).toMatchObject({ redeemedDebt: debt, iterations: count });
  expect(latest).toHaveBeenCalledTimes(count);
});

it("stops a long scan at its deadline and rejects cyclic ordering", async () => {
  const { reader, latest, next } = setup();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
  await expect(reader.readSnapshot(100n, undefined, now + 4000)).rejects.toThrow(
    "deadline exceeded",
  );
  expect(latest.mock.calls.length).toBeLessThan(4);
  vi.restoreAllMocks();
  next.mockResolvedValue({ result: 2 });
  await expect(reader.readSnapshot(100n)).rejects.toThrow("cyclic redemption order");
});
