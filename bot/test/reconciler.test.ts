import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { NormalizedBranch } from "../src/liquidation/config/types.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { Reconciler } from "../src/liquidation/services/reconciler.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import type { LatestTrove } from "../src/shared/domain/trove.js";
import { branch, policy } from "./helpers.js";

const directories: string[] = [];

function makeStore(): SqliteStore {
  const directory = mkdtempSync(join(tmpdir(), "lucent-reconciler-test-"));
  directories.push(directory);
  return new SqliteStore(join(directory, "state.sqlite"));
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

class FakeReader implements LucentReader {
  constructor(
    private readonly branchPolicy: BranchPolicy,
    private readonly sorted: SortedTroveIds,
    private readonly troves: Map<number, LatestTrove>,
  ) {}

  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    return this.branchPolicy;
  }

  async readSortedTroveIds(_branch: NormalizedBranch, _maxNodes: number): Promise<SortedTroveIds> {
    return this.sorted;
  }

  async readLatestTrove(_branch: NormalizedBranch, troveId: number): Promise<LatestTrove> {
    const trove = this.troves.get(troveId);
    if (!trove) throw new Error(`missing fake trove ${troveId}`);
    return trove;
  }
}

function trove(id: number, status: "Active" | "Zombie", collateral: bigint): LatestTrove {
  return {
    id,
    status,
    entireCollateral: collateral,
    entireDebt: 100n,
    annualInterestRate: 5_000_000_000_000n,
    updatedAt: 1n,
  };
}

describe("reconciler", () => {
  it("includes the zombie pointer and persists ordered candidates", async () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const reader = new FakeReader(
      { ...policy, activeCount: 2n, lastZombieTrove: 2 },
      { ids: [1], declaredSize: 1n },
      new Map([
        [1, trove(1, "Active", 90n)],
        [2, trove(2, "Zombie", 80n)],
      ]),
    );
    const reconciler = new Reconciler(reader, store, 2, 100, 11_000n);
    const result = await reconciler.reconcile(branch);
    expect(result.troves.map((value) => value.id)).toEqual([1, 2]);
    expect(result).toMatchObject({ ready: true, activeTroves: 1, zombieTroves: 1 });
    expect((await reconciler.refreshPolicy(branch)).kind).toBe("policy");
    const updated = await reconciler.prepareEventRefresh(branch, {
      troveIds: [2],
      refreshPolicy: true,
      fullReconciliation: false,
      compatibilityCheck: false,
      blockCompatibility: false,
    });
    expect(updated).toMatchObject({ kind: "event", activeTroves: 1, zombieTroves: 1 });
    expect(result.liquidatableTroves).toBe(2);
    expect(result.compatibility).toBe("read-compatible");
    store.close();
  });

  it("rejects a moving or inconsistent sorted list", async () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const reader = new FakeReader(policy, { ids: [], declaredSize: 0n }, new Map());
    const reconciler = new Reconciler(reader, store, 1, 100, 11_000n);
    await expect(reconciler.reconcile(branch)).rejects.toThrow(/active-count race on pass 3/);
    store.close();
  });

  it("reconciles the mainnet close and redemption while retaining the other open Trove", async () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const positions = new Map<number, LatestTrove>([
      [1, trove(1, "Active", 180n)],
      [2, trove(2, "Active", 165n)],
      [3, trove(3, "Active", 155n)],
    ]);
    const before = new FakeReader(
      { ...policy, activeCount: 3n, ledger: 65923199n },
      { ids: [1, 2, 3], declaredSize: 3n },
      positions,
    );
    await new Reconciler(before, store, 2, 100, 11_000n).reconcile(branch);
    positions.set(3, { ...trove(3, "Active", 0n), status: "ClosedByOwner", entireDebt: 0n });
    positions.set(2, trove(2, "Zombie", 160n));
    const after = new FakeReader(
      { ...policy, ledger: 65923204n, activeCount: 2n, lastZombieTrove: 2 },
      { ids: [1], declaredSize: 1n },
      positions,
    );
    const reconciler = new Reconciler(after, store, 2, 100, 11_000n);
    expect(await reconciler.reconcile(branch)).toMatchObject({
      ready: true,
      activeTroves: 1,
      zombieTroves: 1,
    });
    expect(store.getTrove(branch.id, 3)?.status).toBe("ClosedByOwner");
    expect(store.getBranchState(branch.id)).toMatchObject({
      ready: true,
      latestLedger: 65923204n,
      activeCount: 2n,
    });
    store.close();
  });

  it("keeps a fully redeemed Zombie after its pointer clears and fails closed if undiscovered", async () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const reader = new FakeReader(
      { ...policy, activeCount: 3n, lastZombieTrove: 3 },
      { ids: [1], declaredSize: 1n },
      new Map([
        [1, trove(1, "Active", 180n)],
        [2, { ...trove(2, "Zombie", 35n), entireDebt: 0n }],
        [3, trove(3, "Zombie", 150n)],
      ]),
    );
    const reconciler = new Reconciler(reader, store, 2, 100, 11_000n);
    await expect(reconciler.reconcile(branch)).rejects.toThrow(/fetched 2 open/);
    expect(store.getBranchState(branch.id)?.ready).toBe(false);
    const report = await reconciler.prepareEventRefresh(branch, {
      troveIds: [2, 3],
      refreshPolicy: true,
      fullReconciliation: true,
      compatibilityCheck: false,
      blockCompatibility: false,
    });
    expect(report).toMatchObject({ ready: true, activeTroves: 1, zombieTroves: 2 });
    expect(report?.troves.find((t) => t.id === 2)?.liquidatable).toBe(false);
    store.close();
  });

  it("rejects a sorted Zombie or a stale zombie pointer even when the total count matches", async () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    for (const [sortedId, pointer] of [
      [2, 2],
      [1, 1],
    ] as const) {
      const reader = new FakeReader(
        { ...policy, lastZombieTrove: pointer },
        { ids: [sortedId], declaredSize: 1n },
        new Map([[sortedId, trove(sortedId, sortedId === 2 ? "Zombie" : "Active", 160n)]]),
      );
      const reconciler = new Reconciler(reader, store, 1, 100, 11_000n);
      await expect(reconciler.reconcile(branch)).rejects.toThrow(/race on pass 3/);
    }
    store.close();
  });

  it("keeps an on-chain shutdown branch non-executable without relying on event retention", async () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const reader = new FakeReader(
      { ...policy, shutdown: true },
      { ids: [1], declaredSize: 1n },
      new Map([[1, trove(1, "Active", 90n)]]),
    );
    const reconciler = new Reconciler(reader, store, 1, 100, 11_000n);

    const result = await reconciler.reconcile(branch);

    expect(result.ready).toBe(false);
    expect(store.getBranchState(branch.id)).toMatchObject({ ready: false, shutdown: true });
    store.close();
  });
});
