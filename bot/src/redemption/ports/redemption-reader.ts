import type { RedemptionBranchInput, RedemptionRouting } from "../domain/routing.js";

export type RedemptionBranchSnapshot = RedemptionBranchInput & {
  branchManager: string;
  registeredBranchMatchesDeployment: boolean;
  redemptionRate: bigint | null;
  allocation: bigint;
};

export type RedemptionSnapshot = {
  observedAt: string;
  ledger: bigint;
  ledgerStart: bigint;
  ledgerEnd: bigint;
  ledgerSpan: number;
  registry: string;
  registryVersion: number;
  expectedRegistryVersion: number;
  registryVersionSupported: boolean;
  starUsd: string;
  starUsdMatchesDeployment: boolean;
  tokens: string[];
  topologyMatchesDeployment: boolean;
  baseRate: bigint;
  decayedBaseRate: bigint;
  iterationLimit: number;
  routing: RedemptionRouting;
  branches: RedemptionBranchSnapshot[];
  projection: {
    redeemedDebt: bigint;
    collateralSent: bigint;
    collateralFee: bigint;
    branchesUsed: number;
    iterations: number;
    targetBranchId: string | null;
    targetTroveId: number | null;
  } | null;
  blockedReasons: string[];
};

export interface RedemptionReader {
  /**
   * The current ledger sequence, from a cheap call. A reader that has it lets the monitor skip a
   * snapshot when no ledger has closed since the last one.
   */
  latestLedger?(): Promise<bigint>;
  /**
   * The authoritative snapshot: always read one call at a time from the protocol contracts.
   * Preflight, sizing, planning, preparation and every other step that signs or fixes a
   * transaction's contents reads here and nowhere else.
   */
  readSnapshot(
    requestedDebt: bigint,
    maxIterations?: number,
    deadline?: number,
  ): Promise<RedemptionSnapshot>;
  /**
   * The same snapshot for the redemption MONITOR only (readiness and the quote API). A reader
   * with a lens may produce it from one simulation, cross-checked against `readSnapshot`; test
   * doubles need not implement it. Nothing that signs may call it.
   */
  readMonitoringSnapshot?(
    requestedDebt: bigint,
    maxIterations?: number,
    deadline?: number,
  ): Promise<RedemptionSnapshot>;
  /** A non-blocking note about the monitoring reads (for example "lens reads are off"), if any. */
  monitoringNotes?(): string[];
}
