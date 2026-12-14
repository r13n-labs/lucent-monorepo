export type TtlTargetKind =
  | "contract_instance"
  | "contract_code"
  | "asset_instance"
  | "persistent_contract_data";

export type TtlHealthState =
  | "healthy"
  | "warning"
  | "renewal"
  | "critical"
  | "missing"
  | "incompatible";

export type TtlThresholds = {
  warningLedgers: bigint;
  renewalLedgers: bigint;
  criticalLedgers: bigint;
};

export type TtlTarget = {
  id: string;
  kind: TtlTargetKind;
  ledgerKeyXdr: string;
  contractId: string | null;
  wasmHash: string | null;
  roles: string[];
  branchIds: string[];
  expectedWasmHash: string | null;
};

export type TtlObservation = TtlTarget & {
  latestLedger: bigint;
  liveUntilLedger: bigint | null;
  remainingLedgers: bigint | null;
  state: TtlHealthState;
  actualWasmHash: string | null;
};

export type TtlAuditSnapshot = {
  observedAt: string;
  latestLedger: bigint;
  staticInventoryComplete: boolean;
  persistentCoverage: "not-implemented" | "incomplete" | "complete";
  productionReady: boolean;
  blockers: string[];
  targets: TtlObservation[];
};

export function classifyTtl(
  remainingLedgers: bigint | null,
  compatible: boolean,
  thresholds: TtlThresholds,
): TtlHealthState {
  if (!compatible) return "incompatible";
  if (remainingLedgers === null) return "missing";
  if (remainingLedgers <= thresholds.criticalLedgers) return "critical";
  if (remainingLedgers <= thresholds.renewalLedgers) return "renewal";
  if (remainingLedgers <= thresholds.warningLedgers) return "warning";
  return "healthy";
}
