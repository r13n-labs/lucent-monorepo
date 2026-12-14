import { createHash } from "node:crypto";

import type { TtlAuditSnapshot, TtlObservation } from "./ttl-target.js";

export type TtlRestorationPlan = {
  fingerprint: string;
  generatedAt: string;
  observedAt: string;
  latestLedger: bigint;
  footprintBytes: number;
  targets: TtlObservation[];
};

function strictBase64Bytes(value: string, targetId: string): number {
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== value) {
    throw new Error(`TTL restoration target ${targetId} has invalid ledger-key XDR`);
  }
  return decoded.length;
}

export function ttlRestorationFingerprint(targets: readonly TtlObservation[]): string {
  const hash = createHash("sha256");
  hash.update("lucent-ttl-restoration-v1:\n");
  for (const target of targets) hash.update(`${target.id}:${target.ledgerKeyXdr}\n`);
  return hash.digest("hex");
}

export class TtlRestorationPlanner {
  constructor(
    private readonly maxKeysPerTransaction: number,
    private readonly maxFootprintBytes: number,
    private readonly clock: () => Date = () => new Date(),
  ) {
    if (!Number.isInteger(maxKeysPerTransaction) || maxKeysPerTransaction < 1) {
      throw new Error("TTL restoration key limit must be a positive integer");
    }
    if (!Number.isInteger(maxFootprintBytes) || maxFootprintBytes < 1) {
      throw new Error("TTL restoration footprint limit must be a positive integer");
    }
  }

  plan(snapshot: TtlAuditSnapshot, requestedTargetIds: readonly string[]): TtlRestorationPlan {
    if (!snapshot.staticInventoryComplete) {
      throw new Error("cannot plan TTL restoration from an incomplete static inventory");
    }
    if (requestedTargetIds.length === 0) {
      throw new Error("TTL restoration requires at least one explicit target ID");
    }
    if (requestedTargetIds.length > this.maxKeysPerTransaction) {
      throw new Error("TTL restoration request exceeds the per-transaction key limit");
    }
    if (new Set(requestedTargetIds).size !== requestedTargetIds.length) {
      throw new Error("TTL restoration target IDs must be unique");
    }

    const observations = new Map<string, TtlObservation>();
    for (const target of snapshot.targets) {
      if (observations.has(target.id)) {
        throw new Error(`TTL audit contains duplicate target ID ${target.id}`);
      }
      observations.set(target.id, target);
    }

    const targets = requestedTargetIds.map((id) => {
      const target = observations.get(id);
      if (!target) throw new Error(`unknown TTL restoration target ${id}`);
      if (target.latestLedger !== snapshot.latestLedger) {
        throw new Error(`TTL restoration target ${id} is from an inconsistent audit ledger`);
      }
      if (target.state !== "missing") {
        throw new Error(`TTL restoration target ${id} is ${target.state}, not missing`);
      }
      if (target.liveUntilLedger !== null || target.remainingLedgers !== null) {
        throw new Error(`TTL restoration target ${id} has inconsistent missing-state metadata`);
      }
      if (
        target.kind === "persistent_contract_data" &&
        snapshot.persistentCoverage !== "complete"
      ) {
        throw new Error("persistent TTL restoration requires complete inventory coverage");
      }
      return target;
    });
    targets.sort((left, right) => left.id.localeCompare(right.id));

    const ledgerKeys = new Set<string>();
    let footprintBytes = 0;
    for (const target of targets) {
      if (ledgerKeys.has(target.ledgerKeyXdr)) {
        throw new Error("TTL restoration targets contain a duplicate ledger key");
      }
      ledgerKeys.add(target.ledgerKeyXdr);
      footprintBytes += strictBase64Bytes(target.ledgerKeyXdr, target.id);
    }
    if (footprintBytes > this.maxFootprintBytes) {
      throw new Error("TTL restoration request exceeds the footprint byte limit");
    }

    return {
      fingerprint: ttlRestorationFingerprint(targets),
      generatedAt: this.clock().toISOString(),
      observedAt: snapshot.observedAt,
      latestLedger: snapshot.latestLedger,
      footprintBytes,
      targets,
    };
  }
}
