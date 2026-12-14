import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import type { TtlAuditSnapshot, TtlObservation } from "../domain/ttl-target.js";

export interface TtlSnapshotStore {
  initialize(deployment: NormalizedDeployment): void;
  saveSnapshot(snapshot: TtlAuditSnapshot): void;
  listTargets(): TtlObservation[];
  close(): void;
}
