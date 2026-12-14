import type { TtlReviewedInventorySeed } from "../config/inventory-seed.js";
import type {
  TtlActorDiscovery,
  TtlActorLifecycle,
  TtlDynamicActor,
  TtlDynamicActorKind,
  TtlEventCheckpoint,
  TtlInventorySeedIdentity,
  TtlPersistentEvent,
} from "../domain/inventory-state.js";

export interface TtlInventoryStateStore {
  initializeInventorySeed(seed: TtlReviewedInventorySeed): void;
  getInventorySeed(): TtlInventorySeedIdentity | null;
  listDynamicActors(branchId: string): TtlDynamicActor[];
  updateDynamicActor(input: {
    branchId: string;
    kind: TtlDynamicActorKind;
    actorId: string;
    lifecycle: TtlActorLifecycle;
    proofLedger: bigint;
  }): void;
  getEventCheckpoint(branchId: string): TtlEventCheckpoint | null;
  markReconciliationComplete(input: {
    branchId: string;
    expectedCursor: string;
    proofLedger: bigint;
  }): boolean;
  commitEventPage(input: {
    branchId: string;
    events: TtlPersistentEvent[];
    discoveries: TtlActorDiscovery[];
    checkpoint: Omit<TtlEventCheckpoint, "branchId" | "reconciliationRequiredLedger" | "updatedAt">;
  }): void;
}
