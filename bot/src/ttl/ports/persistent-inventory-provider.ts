import type { LucentPersistentTarget } from "../domain/persistent-target.js";

export type TtlPersistentInventoryRefresh = {
  complete: boolean;
  fingerprint: string | null;
  proofLedger: bigint | null;
  blockers: string[];
  targets: LucentPersistentTarget[];
};

export interface TtlPersistentInventoryProvider {
  refresh(): Promise<TtlPersistentInventoryRefresh>;
}
