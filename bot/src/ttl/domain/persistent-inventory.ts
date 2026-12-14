import { createHash } from "node:crypto";

import {
  LUCENT_PERSISTENT_LAYOUT_PROVENANCE,
  type LucentPersistentKeySpec,
  type LucentPersistentTarget,
  persistentLayoutProvenance,
} from "./persistent-target.js";

export const LUCENT_PERSISTENT_KINDS = [
  "trove",
  "trove_batch",
  "trove_batch_members",
  "interest_delegate",
  "interest_batch_manager",
  "sorted_node",
  "stability_collateral_sum",
  "stability_yield_sum",
  "stability_deposit",
  "collateral_surplus_claim",
  "nft_owner",
  "nft_balance",
] as const satisfies readonly LucentPersistentKeySpec["kind"][];

export type PersistentStorageVersions = Record<
  keyof typeof LUCENT_PERSISTENT_LAYOUT_PROVENANCE.storageVersions,
  number
>;

export type PersistentEventCoverage =
  | {
      kind: "complete-history";
      fromLedger: bigint | null;
      fromCursor?: string | null;
      throughLedger: bigint;
    }
  | {
      kind: "reviewed-seed";
      seedLedger: bigint;
      seedFingerprint: string;
      eventsThroughLedger: bigint;
    }
  | { kind: "incomplete"; reason: string };

export type PersistentInventoryProof = {
  branchId: string;
  sourceCommit: string | null;
  localBuild?: boolean;
  proofLedger: bigint;
  storageVersions: Partial<PersistentStorageVersions>;
  coveredKinds: LucentPersistentKeySpec["kind"][];
  troveReconciliationComplete: boolean;
  eventCoverage: PersistentEventCoverage;
  reconciliationBlockers?: string[];
  targets: LucentPersistentTarget[];
};

export type PersistentInventoryResult = {
  complete: boolean;
  fingerprint: string | null;
  blockers: string[];
  renewalTargets: LucentPersistentTarget[];
};

function isSha256(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function validateEventCoverage(
  coverage: PersistentEventCoverage,
  proofLedger: bigint,
  blockers: string[],
): void {
  if (coverage.kind === "incomplete") {
    blockers.push(`persistent event coverage is incomplete: ${coverage.reason}`);
    return;
  }
  if (coverage.kind === "complete-history") {
    const hasLedgerOrigin = coverage.fromLedger !== null;
    const hasCursorOrigin = (coverage.fromCursor?.trim().length ?? 0) > 0;
    if (
      (!hasLedgerOrigin && !hasCursorOrigin) ||
      (coverage.fromLedger !== null && coverage.fromLedger < 0n) ||
      (coverage.fromLedger !== null && coverage.throughLedger < coverage.fromLedger) ||
      coverage.throughLedger < proofLedger
    ) {
      blockers.push("persistent complete-history origin does not cover the proof ledger");
    }
    return;
  }
  if (
    coverage.seedLedger < 0n ||
    coverage.eventsThroughLedger < coverage.seedLedger ||
    coverage.eventsThroughLedger < proofLedger
  ) {
    blockers.push("persistent seed/event ledger range does not cover the proof ledger");
  }
  if (!isSha256(coverage.seedFingerprint)) {
    blockers.push("persistent reviewed seed fingerprint must be a lowercase SHA-256 digest");
  }
}

function fingerprint(proof: PersistentInventoryProof, targets: LucentPersistentTarget[]): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      branchId: proof.branchId,
      sourceCommit: proof.sourceCommit,
      ...(proof.localBuild ? { localBuild: true } : {}),
      proofLedger: proof.proofLedger.toString(),
      storageVersions: proof.storageVersions,
      coveredKinds: [...proof.coveredKinds].sort(),
      eventCoverage: JSON.stringify(proof.eventCoverage, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    }),
  );
  for (const target of targets) {
    hash.update(
      `${target.id}:${target.ledgerKeyXdr}:${target.lifecycle}:${target.proofLedger.toString()}\n`,
    );
  }
  return hash.digest("hex");
}

export function evaluatePersistentInventory(
  proof: PersistentInventoryProof,
): PersistentInventoryResult {
  const blockers: string[] = [];
  blockers.push(...(proof.reconciliationBlockers ?? []));
  const layout = persistentLayoutProvenance(proof.sourceCommit, proof.localBuild);
  if (layout === null) {
    blockers.push(
      `unsupported Lucent persistent layout source commit ${proof.sourceCommit ?? "missing"}`,
    );
  }
  if (proof.proofLedger < 0n) blockers.push("persistent proof ledger must be non-negative");
  for (const [role, expected] of Object.entries(
    (layout ?? LUCENT_PERSISTENT_LAYOUT_PROVENANCE).storageVersions,
  ) as Array<[keyof PersistentStorageVersions, number]>) {
    const actual = proof.storageVersions[role];
    if (actual !== expected) {
      blockers.push(
        `${role} storage version ${actual ?? "missing"} does not match supported version ${expected}`,
      );
    }
  }
  const covered = new Set(proof.coveredKinds);
  if (covered.size !== proof.coveredKinds.length) {
    blockers.push("persistent coverage contains duplicate categories");
  }
  for (const kind of LUCENT_PERSISTENT_KINDS) {
    if (!covered.has(kind)) blockers.push(`persistent category ${kind} is not covered`);
  }
  if (!proof.troveReconciliationComplete) {
    blockers.push("trove persistent-state reconciliation is incomplete");
  }
  validateEventCoverage(proof.eventCoverage, proof.proofLedger, blockers);

  const byId = new Set<string>();
  const byLedgerKey = new Map<string, string>();
  for (const target of proof.targets) {
    if (target.branchId !== proof.branchId) {
      blockers.push(`persistent target ${target.id} belongs to another branch`);
    }
    if (target.proofLedger > proof.proofLedger || target.proofLedger < 0n) {
      blockers.push(`persistent target ${target.id} has an invalid proof ledger`);
    }
    if (byId.has(target.id)) blockers.push(`duplicate persistent target id ${target.id}`);
    byId.add(target.id);
    const existing = byLedgerKey.get(target.ledgerKeyXdr);
    if (existing && existing !== target.id) {
      blockers.push(`persistent ledger key is shared by ${existing} and ${target.id}`);
    }
    byLedgerKey.set(target.ledgerKeyXdr, target.id);
    if (!covered.has(target.key.kind)) {
      blockers.push(`persistent target ${target.id} uses an uncovered category`);
    }
    if (target.source === "reviewed-seed" && proof.eventCoverage.kind !== "reviewed-seed") {
      blockers.push(`persistent target ${target.id} has no reviewed seed proof`);
    }
  }

  const renewalTargets = proof.targets
    .filter((target) => target.lifecycle !== "retired")
    .sort((left, right) => left.id.localeCompare(right.id));
  const uniqueBlockers = [...new Set(blockers)].sort();
  return {
    complete: uniqueBlockers.length === 0,
    fingerprint: uniqueBlockers.length === 0 ? fingerprint(proof, renewalTargets) : null,
    blockers: uniqueBlockers,
    renewalTargets,
  };
}
