import type { LatestTrove } from "../../shared/domain/trove.js";
import type { NormalizedBranch } from "../config/types.js";

export type RiskParameters = {
  minimumCollateralRatio: bigint;
};

export type ContractVersions = {
  branchManager: number;
  troveManager: number;
  sortedTroves: number;
  priceFeed: number;
};

export type BranchPolicy = {
  ledger: bigint;
  effectivePrice: bigint;
  priceFeedUpdatedAt: bigint | null;
  shutdown: boolean;
  bootstrapping?: boolean;
  mintingDebtAllowed?: boolean;
  pauseGuardian?: string;
  risk: RiskParameters;
  /** TroveManager.active_count counts all open Troves, including unsorted Zombies. */
  activeCount: bigint;
  lastZombieTrove: number | null;
  stabilityPoolDeposits?: bigint;
  versions: ContractVersions;
};

export type SortedTroveIds = {
  ids: number[];
  declaredSize: bigint;
};

export interface LucentReader {
  /**
   * The authoritative branch policy: always read one call at a time from the protocol contracts.
   * Everything that decides to sign or fixes a transaction's contents (the execution path, operator
   * commands, full reconciliation) reads here and nowhere else.
   */
  readBranchPolicy(branch: NormalizedBranch): Promise<BranchPolicy>;
  /**
   * The same policy for the per-ledger MONITORING refresh only. A reader with a lens may produce it
   * from one simulation, cross-checked against `readBranchPolicy`; anything it gets wrong can at
   * worst add or hide a candidate that the execution path re-reads and rejects or confirms.
   * A reader without a lens returns the individual read; test doubles need not implement it.
   */
  readMonitoringPolicy?(branch: NormalizedBranch): Promise<BranchPolicy>;
  /** A non-blocking note about the monitoring reads (for example "lens reads are off"), if any. */
  monitoringNotes?(): string[];
  readSortedTroveIds(branch: NormalizedBranch, maxNodes: number): Promise<SortedTroveIds>;
  readLatestTrove(branch: NormalizedBranch, troveId: number): Promise<LatestTrove>;
}
