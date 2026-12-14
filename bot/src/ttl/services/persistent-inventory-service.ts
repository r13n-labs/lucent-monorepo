import { createHash } from "node:crypto";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import {
  LUCENT_PERSISTENT_KINDS,
  evaluatePersistentInventory,
} from "../domain/persistent-inventory.js";
import type { LucentPersistentTarget } from "../domain/persistent-target.js";
import type { TtlInventoryStateStore } from "../ports/inventory-state-store.js";
import type {
  TtlPersistentInventoryProvider,
  TtlPersistentInventoryRefresh,
} from "../ports/persistent-inventory-provider.js";
import type {
  BranchPersistentInventoryRead,
  StellarPersistentInventoryReader,
} from "../stellar/persistent-inventory-reader.js";
import type { TtlInventoryEventReplay } from "./inventory-event-replay.js";

const MAX_CONVERGENCE_ROUNDS = 3;

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function combinedFingerprint(targets: readonly LucentPersistentTarget[]): string {
  const hash = createHash("sha256");
  for (const target of targets) hash.update(`${target.id}:${target.ledgerKeyXdr}\n`);
  return hash.digest("hex");
}

export class TtlPersistentInventoryService implements TtlPersistentInventoryProvider {
  constructor(
    private readonly deployment: NormalizedDeployment,
    private readonly store: TtlInventoryStateStore,
    private readonly eventReplay: Pick<TtlInventoryEventReplay, "replay">,
    private readonly reader: Pick<StellarPersistentInventoryReader, "readBranch">,
    private readonly maxProofAgeLedgers: bigint,
  ) {
    if (maxProofAgeLedgers < 0n) {
      throw new Error("TTL persistent proof age must be non-negative");
    }
  }

  async refresh(): Promise<TtlPersistentInventoryRefresh> {
    const results = await Promise.all(
      this.deployment.branches.map((branch) => this.#refreshBranch(branch)),
    );
    const blockers = uniqueSorted(results.flatMap((result) => result.blockers));
    const complete = results.every((result) => result.complete) && blockers.length === 0;
    const targets = complete
      ? results
          .flatMap((result) => result.targets)
          .sort((left, right) => left.id.localeCompare(right.id))
      : [];
    const proofLedgers = results.flatMap((result) =>
      result.proofLedger === null ? [] : [result.proofLedger],
    );
    return {
      complete,
      fingerprint: complete ? combinedFingerprint(targets) : null,
      proofLedger:
        proofLedgers.length === 0
          ? null
          : proofLedgers.reduce((highest, value) => (value > highest ? value : highest)),
      blockers,
      targets,
    };
  }

  async #refreshBranch(
    branch: NormalizedDeployment["branches"][number],
  ): Promise<TtlPersistentInventoryRefresh> {
    const seed = this.store.getInventorySeed();
    const hasCoverageOrigin =
      seed !== null ||
      branch.initialEventLedger !== null ||
      (branch.initialEventCursor?.trim().length ?? 0) > 0;
    if (!hasCoverageOrigin) {
      const read = await this.reader.readBranch(branch, this.store.listDynamicActors(branch.id));
      this.#applyActorUpdates(read);
      return {
        complete: false,
        fingerprint: null,
        proofLedger: read.proofLedger,
        blockers: uniqueSorted([
          ...read.blockers,
          `${branch.id} persistent inventory requires a reviewed seed or complete event-history origin`,
        ]),
        targets: [],
      };
    }

    let lastRead: BranchPersistentInventoryRead | null = null;
    let lastLatestLedger = 0n;
    let convergenceReason = `${branch.id} persistent reconciliation did not converge`;
    for (let round = 0; round < MAX_CONVERGENCE_ROUNDS; round += 1) {
      const before = await this.eventReplay.replay(branch);
      lastLatestLedger = before.latestLedger;
      if (!before.caughtUp) {
        convergenceReason = `${branch.id} persistent event replay exceeded its page budget`;
        continue;
      }
      const read = await this.reader.readBranch(branch, this.store.listDynamicActors(branch.id));
      lastRead = read;
      if (read.proofLedger < before.checkpointLedger) {
        convergenceReason = `${branch.id} persistent state RPC lagged behind its event checkpoint`;
        continue;
      }
      this.#applyActorUpdates(read);
      const after = await this.eventReplay.replay(branch);
      lastLatestLedger = after.latestLedger;
      const checkpoint = this.store.getEventCheckpoint(branch.id);
      const hasCandidate = this.store
        .listDynamicActors(branch.id)
        .some((actor) => actor.lifecycle === "candidate");
      if (
        !after.caughtUp ||
        after.requiresStateReconciliation ||
        hasCandidate ||
        !checkpoint ||
        checkpoint.ledger < read.proofLedger
      ) {
        convergenceReason = `${branch.id} persistent state changed during reconciliation`;
        continue;
      }
      if (
        !this.store.markReconciliationComplete({
          branchId: branch.id,
          expectedCursor: checkpoint.cursor,
          proofLedger: read.proofLedger,
        })
      ) {
        convergenceReason = `${branch.id} persistent checkpoint advanced before proof commit`;
        continue;
      }
      if (
        lastLatestLedger > read.proofLedger &&
        lastLatestLedger - read.proofLedger > this.maxProofAgeLedgers
      ) {
        convergenceReason = `${branch.id} persistent proof is older than the configured ledger limit`;
        continue;
      }
      const eventCoverage = seed
        ? {
            kind: "reviewed-seed" as const,
            seedLedger: seed.seedLedger,
            seedFingerprint: seed.fingerprint,
            eventsThroughLedger: checkpoint.ledger,
          }
        : {
            kind: "complete-history" as const,
            fromLedger: branch.initialEventLedger,
            fromCursor: branch.initialEventCursor ?? null,
            throughLedger: checkpoint.ledger,
          };
      const evaluated = evaluatePersistentInventory({
        branchId: branch.id,
        sourceCommit: branch.sourceCommit,
        ...(branch.localBuild ? { localBuild: true } : {}),
        proofLedger: read.proofLedger,
        storageVersions: read.storageVersions,
        coveredKinds: [...LUCENT_PERSISTENT_KINDS],
        troveReconciliationComplete: read.troveReconciliationComplete,
        eventCoverage,
        reconciliationBlockers: read.blockers,
        targets: read.targets,
      });
      return {
        complete: evaluated.complete,
        fingerprint: evaluated.fingerprint,
        proofLedger: read.proofLedger,
        blockers: evaluated.blockers.map((blocker) => `${branch.id}: ${blocker}`),
        targets: evaluated.complete ? evaluated.renewalTargets : [],
      };
    }
    return {
      complete: false,
      fingerprint: null,
      proofLedger: lastRead?.proofLedger ?? null,
      blockers: uniqueSorted([...(lastRead?.blockers ?? []), convergenceReason]),
      targets: [],
    };
  }

  #applyActorUpdates(read: BranchPersistentInventoryRead): void {
    for (const update of read.actorUpdates) {
      this.store.updateDynamicActor({
        branchId: read.branchId,
        ...update,
        proofLedger: read.proofLedger,
      });
    }
  }
}
