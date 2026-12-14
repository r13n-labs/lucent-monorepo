export const TTL_DYNAMIC_ACTOR_KINDS = [
  "registered_batch_manager",
  "stability_depositor",
  "surplus_claimant",
] as const;

export type TtlDynamicActorKind = (typeof TTL_DYNAMIC_ACTOR_KINDS)[number];
export type TtlActorLifecycle = "candidate" | "active" | "retired";
export type TtlActorDiscoverySource = "reviewed-seed" | "event" | "reconciliation";

export type TtlDynamicActor = {
  branchId: string;
  kind: TtlDynamicActorKind;
  actorId: string;
  lifecycle: TtlActorLifecycle;
  discoverySource: TtlActorDiscoverySource;
  proofLedger: bigint;
  updatedAt: string;
};

export type TtlActorDiscovery = Pick<TtlDynamicActor, "kind" | "actorId" | "proofLedger"> & {
  eventId: string;
};

export type TtlPersistentEvent = {
  id: string;
  ledger: bigint;
  contractId: string;
  transactionHash: string;
  root: string;
  action: string;
  topics: string[];
  processingResult: "relevant" | "ignored";
};

export type TtlEventCheckpoint = {
  branchId: string;
  cursor: string;
  ledger: bigint;
  coverageKind: "complete-history" | "reviewed-seed";
  seedFingerprint: string | null;
  reconciliationRequired: boolean;
  reconciliationRequiredLedger: bigint | null;
  updatedAt: string;
};

export type TtlInventorySeedIdentity = {
  fingerprint: string;
  seedLedger: bigint;
  sourceCommit: string;
  evidenceSha256: string;
  reviewedAt: string;
  reviewer: string;
  loadedAt: string;
};
