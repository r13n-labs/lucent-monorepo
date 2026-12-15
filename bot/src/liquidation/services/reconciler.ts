import { createTroveSnapshot } from "../../shared/domain/precision.js";
import { type LatestTrove, type TroveSnapshot, isOpenStatus } from "../../shared/domain/trove.js";
import type { NormalizedBranch } from "../config/types.js";
import type { EventImpact } from "../domain/protocol-event.js";
import type { BranchPolicy, LucentReader } from "../ports/lucent-reader.js";
import type { StateStore, StoredBranchState } from "../ports/state-store.js";
import { type CompatibilityResult, evaluateCompatibility } from "../stellar/compatibility.js";

export type ReconciliationReport = {
  kind: "full" | "policy" | "event";
  branchId: string;
  policy: BranchPolicy;
  compatibility: StoredBranchState["compatibility"];
  compatibilityReasons: string[];
  troves: TroveSnapshot[];
  activeTroves: number;
  zombieTroves: number;
  liquidatableTroves: number;
  nearLiquidationTroves: number;
  ready: boolean;
  reconciledAt: string | null;
};

async function mapConcurrent<T, U>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<U>,
): Promise<U[]> {
  if (values.length === 0) return [];
  const output = new Array<U>(values.length);
  const entries = values.entries();
  const worker = async () => {
    for (;;) {
      const next = entries.next();
      if (next.done) return;
      const [index, value] = next.value;
      output[index] = await mapper(value);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return output;
}

// A redemption removes a Zombie from SortedTroves without closing it. The
// last-zombie pointer can clear even while a fully redeemed Trove remains open.
function matchesOpenTroves(policy: BranchPolicy, troves: readonly LatestTrove[]): boolean {
  const open = troves.filter((trove) => isOpenStatus(trove.status));
  return (
    BigInt(open.length) === policy.activeCount &&
    (policy.lastZombieTrove === null ||
      open.some((trove) => trove.id === policy.lastZombieTrove && trove.status === "Zombie"))
  );
}

function report(
  kind: ReconciliationReport["kind"],
  branchId: string,
  policy: BranchPolicy,
  compatibility: CompatibilityResult,
  troves: TroveSnapshot[],
  reconciledAt: string | null = null,
): ReconciliationReport {
  return {
    kind,
    branchId,
    policy,
    compatibility: compatibility.status,
    compatibilityReasons: compatibility.reasons,
    troves,
    activeTroves: troves.filter((trove) => trove.status === "Active").length,
    zombieTroves: troves.filter((trove) => trove.status === "Zombie").length,
    liquidatableTroves: troves.filter((trove) => trove.liquidatable).length,
    nearLiquidationTroves: troves.filter((trove) => trove.nearLiquidation).length,
    ready: compatibility.status !== "incompatible" && !policy.shutdown,
    reconciledAt,
  };
}

export class Reconciler {
  constructor(
    private readonly reader: LucentReader,
    private readonly store: StateStore,
    private readonly readConcurrency: number,
    private readonly maxTraversalNodes: number,
    private readonly warningRatioBps: bigint,
  ) {}

  #compatibility(branch: NormalizedBranch, policy: BranchPolicy): CompatibilityResult {
    const evaluated = evaluateCompatibility(branch, policy.versions);
    const state = this.store.getBranchState(branch.id);
    if (!state?.compatibilityBlocked) return evaluated;
    return {
      status: "incompatible",
      reasons: [
        state.compatibilityBlockReason ??
          "an executed contract upgrade requires an approved deployment manifest",
        ...evaluated.reasons,
      ],
    };
  }

  async prepareFullReconciliation(
    branch: NormalizedBranch,
    observedTroveIds: readonly number[] = [],
  ): Promise<ReconciliationReport> {
    let consistencyError = "reconciliation did not run";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const policy = await this.reader.readBranchPolicy(branch);
      const sorted = await this.reader.readSortedTroveIds(branch, this.maxTraversalNodes);
      const sortedIds = new Set(sorted.ids);
      if (
        sortedIds.size !== sorted.ids.length ||
        BigInt(sortedIds.size) !== sorted.declaredSize ||
        sorted.declaredSize > policy.activeCount
      ) {
        consistencyError =
          `active-count race on pass ${attempt}: walked ${sorted.ids.length}, ` +
          `contract reports ${policy.activeCount}`;
        continue;
      }

      const previousOpenIds = this.store
        .listTroves(branch.id)
        .filter((trove) => isOpenStatus(trove.status))
        .map((trove) => trove.id);
      const ids = new Set(sortedIds);
      if (policy.lastZombieTrove !== null) ids.add(policy.lastZombieTrove);
      for (const id of previousOpenIds) ids.add(id);
      // A Trove may have opened and been fully redeemed between polls.
      // Use events for discovery only. Re-read each status from the contract.
      if (sorted.declaredSize < policy.activeCount) {
        for (const id of observedTroveIds) ids.add(id);
      }
      if (ids.size > this.maxTraversalNodes) {
        throw new Error(`Trove reconciliation exceeded ${this.maxTraversalNodes} IDs`);
      }

      const latest = await mapConcurrent([...ids], this.readConcurrency, async (id) => {
        const trove = await this.reader.readLatestTrove(branch, id);
        if (trove.id !== id) throw new Error(`expected Trove ${id}, received ${trove.id}`);
        return trove;
      });
      if (!matchesOpenTroves(policy, latest)) {
        const open = latest.filter((trove) => isOpenStatus(trove.status)).length;
        consistencyError =
          `active-count race on pass ${attempt}: fetched ${open} open, ` +
          `contract reports ${policy.activeCount}, last zombie ${policy.lastZombieTrove}`;
        continue;
      }
      if (latest.some((trove) => sortedIds.has(trove.id) !== (trove.status === "Active"))) {
        consistencyError = `trove-state race on pass ${attempt}: sorted IDs differ from Active Troves`;
        continue;
      }

      const observedAt = new Date().toISOString();
      const troves = this.#snapshots(branch, policy, latest, observedAt);
      const compatibility = this.#compatibility(branch, policy);
      return report("full", branch.id, policy, compatibility, troves, observedAt);
    }
    throw new Error(consistencyError);
  }

  async reconcile(branch: NormalizedBranch): Promise<ReconciliationReport> {
    const result = await this.prepareFullReconciliation(branch);
    this.#saveReconciliation(branch, result);
    return result;
  }

  /**
   * The policy for the per-ledger monitoring refresh, the one read a reader may serve from a lens.
   * Full reconciliation, event refreshes, operator commands and the whole execution path keep
   * calling `readBranchPolicy`, which is always individual.
   */
  #monitoringPolicy(branch: NormalizedBranch): Promise<BranchPolicy> {
    return this.reader.readMonitoringPolicy
      ? this.reader.readMonitoringPolicy(branch)
      : this.reader.readBranchPolicy(branch);
  }

  async preparePolicyRefresh(branch: NormalizedBranch): Promise<ReconciliationReport> {
    const state = this.store.getBranchState(branch.id);
    if (!state) return this.prepareFullReconciliation(branch);
    if (
      !state.ready &&
      !state.compatibilityBlocked &&
      state.executionBlockedReason === null &&
      state.shutdown !== true
    ) {
      return this.prepareFullReconciliation(branch);
    }

    const policy = await this.#monitoringPolicy(branch);
    const current = this.store.listTroves(branch.id);
    if (policy.lastZombieTrove !== state.lastZombieTrove || !matchesOpenTroves(policy, current)) {
      return this.prepareFullReconciliation(branch);
    }

    const observedAt = new Date().toISOString();
    const troves = this.#snapshots(branch, policy, current, observedAt);
    const compatibility = this.#compatibility(branch, policy);
    return report("policy", branch.id, policy, compatibility, troves);
  }

  async refreshPolicy(branch: NormalizedBranch): Promise<ReconciliationReport> {
    const result = await this.preparePolicyRefresh(branch);
    if (result.kind === "full") {
      this.#saveReconciliation(branch, result);
    } else {
      this.store.savePolicyRefresh({
        branchId: branch.id,
        policy: result.policy,
        compatibility: result.compatibility,
        troves: result.troves,
      });
    }
    return result;
  }

  async prepareEventRefresh(
    branch: NormalizedBranch,
    impact: EventImpact,
  ): Promise<ReconciliationReport | null> {
    const state = this.store.getBranchState(branch.id);
    if (!impact.refreshPolicy && impact.troveIds.length === 0 && !impact.compatibilityCheck) {
      return null;
    }
    if (
      impact.fullReconciliation ||
      !state ||
      (!state.ready &&
        !state.compatibilityBlocked &&
        state.executionBlockedReason === null &&
        state.shutdown !== true)
    ) {
      return this.prepareFullReconciliation(branch, impact.troveIds);
    }

    const policy = await this.reader.readBranchPolicy(branch);
    const current = new Map<number, LatestTrove>(
      this.store.listTroves(branch.id).map((trove) => [trove.id, trove]),
    );
    const refreshed = await mapConcurrent(impact.troveIds, this.readConcurrency, (id) =>
      this.reader.readLatestTrove(branch, id),
    );
    for (const trove of refreshed) current.set(trove.id, trove);
    if (
      policy.lastZombieTrove !== state.lastZombieTrove ||
      !matchesOpenTroves(policy, [...current.values()])
    ) {
      return this.prepareFullReconciliation(branch, impact.troveIds);
    }

    const observedAt = new Date().toISOString();
    const troves = this.#snapshots(
      branch,
      policy,
      [...current.values()].sort((left, right) => left.id - right.id),
      observedAt,
    );
    return report("event", branch.id, policy, this.#compatibility(branch, policy), troves);
  }
  #snapshots(
    branch: NormalizedBranch,
    policy: BranchPolicy,
    troves: readonly LatestTrove[],
    observedAt: string,
  ): TroveSnapshot[] {
    return troves.map((trove) =>
      createTroveSnapshot({
        branchId: branch.id,
        trove,
        price: policy.effectivePrice,
        minimumCollateralRatio: policy.risk.minimumCollateralRatio,
        warningRatioBps: this.warningRatioBps,
        sourceLedger: policy.ledger,
        observedAt,
      }),
    );
  }
  #saveReconciliation(branch: NormalizedBranch, result: ReconciliationReport): void {
    this.store.saveReconciliation({
      branch,
      policy: result.policy,
      compatibility: result.compatibility,
      troves: result.troves,
      reconciledAt: result.reconciledAt ?? new Date().toISOString(),
    });
  }
}
