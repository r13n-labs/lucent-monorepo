import type { Check } from "./types.ts";

export type GroupId = "network" | "oracle" | "risk" | "keepers" | "events" | "other";

export const GROUPS: { id: GroupId; title: string; description: string }[] = [
  { id: "network", title: "Network & data", description: "RPC, indexer and transaction monitoring" },
  { id: "oracle", title: "Oracle", description: "Price feed freshness" },
  { id: "risk", title: "Protocol risk", description: "Collateral, debt cap, stability pool, shutdown and minting" },
  { id: "keepers", title: "Keepers", description: "Liquidation, redemption and TTL bots" },
  { id: "events", title: "Event feeds", description: "Coverage of admin, redemption and liquidation activity" },
  { id: "other", title: "Other checks", description: "" },
];

const CATEGORY_GROUP: Record<string, GroupId> = {
  rpc: "network",
  indexer: "network",
  transactions: "network",
  oracle: "oracle",
  risk: "risk",
  bots: "keepers",
  admin: "events",
  redemptions: "events",
  liquidations: "events",
};

const own = <T>(map: Record<string, T>, key: string | undefined): T | undefined =>
  key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;

export function groupOf(check: Pick<Check, "key" | "category">): GroupId {
  if (check.key.startsWith("events:")) return "events";
  return own(CATEGORY_GROUP, check.category) ?? "other";
}

const RISK_LABELS: Record<string, string> = {
  "collateral-ratio": "Collateral ratio",
  "debt-cap": "Debt cap usage",
  "sp-coverage": "Stability pool coverage",
  shutdown: "Shutdown status",
  minting: "Debt minting",
};

const EVENT_LABELS: Record<string, string> = {
  admin: "Admin events feed",
  redemptions: "Redemption events feed",
  liquidations: "Liquidation events feed",
};

/** Branch ids are lowercase asset codes in the monitor (e.g. "xlm"). */
function branch(id: string): string {
  return id.toUpperCase();
}

/**
 * Friendly name for a check key. Unknown keys fall back to the raw key so a
 * new check from a newer monitor still renders.
 */
export function checkLabel(key: string): string {
  const parts = key.split(":");
  const [head, a, b] = parts;
  if (key === "indexer") return "Indexer";
  if (key === "transactions") return "Failed-transaction watch";
  if (head === "rpc" && parts.length === 2 && a !== undefined) {
    if (a === "coverage") return "RPC endpoints";
    return /^\d+$/.test(a) ? `RPC endpoint ${Number(a) + 1}` : key;
  }
  if (head === "events" && parts.length === 2 && a !== undefined) {
    return own(EVENT_LABELS, a) ?? key;
  }
  if (head === "oracle" && a) {
    if (parts.length === 2) return `${branch(a)} · Price oracle`;
    if (parts.length === 3 && (b === "primary" || b === "secondary")) {
      return `${branch(a)} · ${b === "primary" ? "Primary" : "Secondary"} price source`;
    }
    return key;
  }
  if (head === "risk" && parts.length === 3 && a && b) {
    const label = own(RISK_LABELS, b);
    return label ? `${branch(a)} · ${label}` : key;
  }
  if (head === "bot" && parts.length === 2 && a) {
    return a === "coverage" ? "Keeper coverage" : `Keeper · ${a}`;
  }
  return key;
}
