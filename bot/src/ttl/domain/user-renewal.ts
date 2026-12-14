import type { LucentPersistentKeySpec } from "./persistent-target.js";

export type TtlUserRenewalIntent =
  | { kind: "trove"; branchId: string; troveId: number }
  | { kind: "stability_deposit"; branchId: string; account: string }
  | { kind: "surplus_claim"; branchId: string; account: string };

export type TtlUserPersistentEntry = {
  semanticId: string;
  key: LucentPersistentKeySpec;
  contractId: string;
  ledgerKeyXdr: string;
  liveUntilLedger: bigint;
  remainingLedgers: bigint;
};

export type PreparedTtlUserRenewal = {
  intent: TtlUserRenewalIntent;
  sourceAccount: string;
  networkPassphrase: string;
  contractId: string;
  functionName: "extend_trove_ttl" | "extend_depositor_ttl" | "extend_claim_ttl";
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  simulationLedger: bigint;
  observationLedger: bigint;
  inclusionFee: bigint;
  resourceFee: bigint;
  totalFee: bigint;
  transactionHash: string;
  unsignedEnvelopeXdr: string;
  footprintLedgerKeys: string[];
  persistentEntries: TtlUserPersistentEntry[];
  minimumLiveUntilLedger: bigint;
  minimumRemainingLedgers: bigint;
};
