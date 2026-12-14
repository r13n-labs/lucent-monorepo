export type ProtocolEventFamily =
  | "trove"
  | "price_feed"
  | "risk"
  | "liquidation"
  | "redemption"
  | "minting"
  | "branch"
  | "roles"
  | "stability-pool"
  | "interest"
  | "registry"
  | "upgrade"
  | "other";

export type ProtocolEvent = {
  id: string;
  ledger: bigint;
  closedAt: string;
  contractId: string;
  transactionHash: string;
  family: ProtocolEventFamily;
  action: string;
  topics: string[];
  troveId: number | null;
};

export type EventCheckpoint = {
  cursor: string;
  ledger: bigint;
};

export type EventImpact = {
  troveIds: number[];
  refreshPolicy: boolean;
  fullReconciliation: boolean;
  compatibilityCheck: boolean;
  blockCompatibility: boolean;
};

export function combineEventImpacts(events: readonly ProtocolEvent[]): EventImpact {
  const troveIds = new Set<number>();
  let refreshPolicy = false;
  let fullReconciliation = false;
  let compatibilityCheck = false;
  let blockCompatibility = false;

  for (const event of events) {
    if (event.troveId !== null) troveIds.add(event.troveId);
    switch (event.family) {
      case "trove":
        refreshPolicy = true;
        break;
      case "price_feed":
      case "risk":
      case "branch":
      case "liquidation":
      case "redemption":
        refreshPolicy = true;
        fullReconciliation ||= event.family === "liquidation" || event.family === "redemption";
        break;
      case "interest":
        refreshPolicy = true;
        fullReconciliation ||= event.troveId === null;
        break;
      case "roles":
      case "registry":
        refreshPolicy = true;
        fullReconciliation = true;
        compatibilityCheck = true;
        break;
      case "upgrade":
        refreshPolicy = true;
        fullReconciliation = true;
        compatibilityCheck = true;
        blockCompatibility ||= event.action === "execute";
        break;
      case "stability-pool":
      case "minting":
        refreshPolicy = true;
        break;
      case "other":
        break;
    }
  }

  return {
    troveIds: [...troveIds].sort((a, b) => a - b),
    refreshPolicy,
    fullReconciliation,
    compatibilityCheck,
    blockCompatibility,
  };
}
