import { createHash } from "node:crypto";

import type { TtlAuditSnapshot, TtlObservation } from "./ttl-target.js";

export type TtlRenewalBatch = {
  fingerprint: string;
  extendTo: number;
  footprintBytes: number;
  targets: TtlObservation[];
};

export type TtlRenewalPlan = {
  generatedAt: string;
  observedAt: string;
  latestLedger: bigint;
  extendTo: number;
  candidateCount: number;
  batches: TtlRenewalBatch[];
};

const KIND_PRIORITY: Record<TtlObservation["kind"], number> = {
  contract_instance: 0,
  contract_code: 1,
  asset_instance: 2,
  persistent_contract_data: 3,
};

function keyFingerprint(ledgerKeyXdr: string): string {
  return createHash("sha256").update(Buffer.from(ledgerKeyXdr, "base64")).digest("hex");
}

function batchFingerprint(extendTo: number, targets: readonly TtlObservation[]): string {
  const hash = createHash("sha256");
  hash.update(`lucent-ttl-renewal-v1:${extendTo}:`);
  for (const target of targets) hash.update(`${target.ledgerKeyXdr}\n`);
  return hash.digest("hex");
}

export function createTtlRenewalBatch(
  extendTo: number,
  targets: TtlObservation[],
): TtlRenewalBatch {
  return {
    fingerprint: batchFingerprint(extendTo, targets),
    extendTo,
    footprintBytes: targets.reduce(
      (total, target) => total + Buffer.from(target.ledgerKeyXdr, "base64").length,
      0,
    ),
    targets,
  };
}

export class TtlRenewalPlanner {
  constructor(
    private readonly renewalThreshold: bigint,
    private readonly extendTo: number,
    private readonly maxKeysPerTransaction: number,
    private readonly maxFootprintBytes: number,
  ) {}

  plan(snapshot: TtlAuditSnapshot): TtlRenewalPlan {
    if (!snapshot.staticInventoryComplete) {
      throw new Error("cannot plan TTL renewal from an incomplete static inventory");
    }
    if (snapshot.targets.some((target) => target.state === "missing")) {
      throw new Error("cannot plan TTL renewal while a required static target is missing");
    }
    if (snapshot.targets.some((target) => target.state === "incompatible")) {
      throw new Error("cannot plan TTL renewal while a contract instance is incompatible");
    }
    const unique = new Map<string, TtlObservation>();
    for (const target of snapshot.targets) {
      if (target.remainingLedgers === null || target.remainingLedgers > this.renewalThreshold) {
        continue;
      }
      const existing = unique.get(target.ledgerKeyXdr);
      if (existing && existing.id !== target.id) {
        throw new Error("duplicate TTL ledger key has conflicting semantic identities");
      }
      unique.set(target.ledgerKeyXdr, target);
    }
    const candidates = [...unique.values()].sort((left, right) => {
      const remaining = (left.remainingLedgers ?? 0n) - (right.remainingLedgers ?? 0n);
      if (remaining !== 0n) return remaining < 0n ? -1 : 1;
      const kind = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind];
      if (kind !== 0) return kind;
      return keyFingerprint(left.ledgerKeyXdr).localeCompare(keyFingerprint(right.ledgerKeyXdr));
    });

    const batches: TtlRenewalBatch[] = [];
    let current: TtlObservation[] = [];
    let currentBytes = 0;
    const flush = (): void => {
      if (current.length === 0) return;
      batches.push(createTtlRenewalBatch(this.extendTo, current));
      current = [];
      currentBytes = 0;
    };
    for (const target of candidates) {
      const bytes = Buffer.from(target.ledgerKeyXdr, "base64").length;
      if (bytes > this.maxFootprintBytes) {
        throw new Error(`TTL target ${target.id} exceeds the footprint byte limit`);
      }
      if (
        current.length >= this.maxKeysPerTransaction ||
        (current.length > 0 && currentBytes + bytes > this.maxFootprintBytes)
      ) {
        flush();
      }
      current.push(target);
      currentBytes += bytes;
    }
    flush();

    return {
      generatedAt: new Date().toISOString(),
      observedAt: snapshot.observedAt,
      latestLedger: snapshot.latestLedger,
      extendTo: this.extendTo,
      candidateCount: candidates.length,
      batches,
    };
  }

  split(batch: TtlRenewalBatch): [TtlRenewalBatch, TtlRenewalBatch] {
    if (batch.targets.length < 2) throw new Error("a single-key TTL batch cannot be split");
    const midpoint = Math.ceil(batch.targets.length / 2);
    const build = (targets: TtlObservation[]): TtlRenewalBatch =>
      createTtlRenewalBatch(batch.extendTo, targets);
    return [build(batch.targets.slice(0, midpoint)), build(batch.targets.slice(midpoint))];
  }
}
