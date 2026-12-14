import {
  explorerContractUrl,
  formatBps,
  formatInteger,
  formatMilliseconds,
  formatPrice,
  formatRatio,
  formatSeconds,
  formatToken,
  isContractId,
  shortContractId,
  type Network,
} from "./format.ts";
import type { Check, DetailValue } from "./types.ts";

export type DetailRow = { label: string; value: string; title?: string; href?: string };

/** Oracle pricing modes reported by the monitor; unknown strings render raw. */
const ORACLE_MODES: Record<string, string> = {
  Single: "Single source",
  PrimaryOnly: "Primary source only",
  SecondaryOnly: "Secondary source only",
  DualAgreed: "Both sources agree",
  DualDiverged: "Sources diverge",
  Terminal: "Halted",
};

export function oracleModeLabel(value: DetailValue): string | null {
  if (typeof value !== "string" || value === "") return null;
  return Object.hasOwn(ORACLE_MODES, value) ? ORACLE_MODES[value]! : value;
}

type Spec = { label: string; format: (value: DetailValue) => string | null };

const bool =
  (yes: string, no: string) =>
  (value: DetailValue): string | null =>
    typeof value === "boolean" ? (value ? yes : no) : null;

const unixSeconds = (value: DetailValue): string | null => {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value))) {
    return null;
  }
  const date = new Date(Number(value) * 1000);
  return Number.isNaN(date.getTime())
    ? null
    : `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
};

/** Known detail keys. Anything else is shown raw under "Details". */
const SPECS: Record<string, Spec> = {
  collateralRatio: { label: "Collateral ratio", format: (v) => (v === null ? "No debt" : formatRatio(v)) },
  criticalCollateralRatio: { label: "Critical below", format: formatRatio },
  shutdownCollateralRatio: { label: "Shutdown below", format: formatRatio },
  debt: { label: "Debt", format: formatToken },
  debtCap: { label: "Debt cap", format: formatToken },
  deposits: { label: "Pool deposits", format: formatToken },
  utilizationBps: { label: "Utilization", format: formatBps },
  warningBps: { label: "Warns at", format: formatBps },
  coverageBps: { label: "Coverage", format: (v) => (v === null ? "No debt" : formatBps(v)) },
  minimumCoverageBps: { label: "Minimum coverage", format: formatBps },
  price: { label: "Price", format: formatPrice },
  redemptionPrice: { label: "Redemption price", format: formatPrice },
  ageSeconds: { label: "Age", format: formatSeconds },
  maxAgeSeconds: { label: "Max age", format: formatSeconds },
  updatedAt: { label: "Updated", format: unixSeconds },
  lastGoodUpdatedAt: { label: "Last good update", format: unixSeconds },
  shutdownAt: {
    label: "Shutdown",
    format: (v) => (v === "0" || v === 0 ? "Not shut down" : unixSeconds(v)),
  },
  mintingDebtAllowed: { label: "Debt minting", format: bool("Enabled", "Paused") },
  latestLedger: { label: "Latest ledger", format: formatInteger },
  ledger: { label: "Ledger", format: formatInteger },
  indexedLedger: { label: "Indexed ledger", format: formatInteger },
  rpcLedger: { label: "RPC ledger", format: formatInteger },
  lagLedgers: { label: "Lag", format: (v) => { const n = formatInteger(v); return n === null ? null : `${n} ${n === "1" ? "ledger" : "ledgers"}`; } },
  scannedThroughLedger: { label: "Scanned through ledger", format: formatInteger },
  monitoringStartLedger: { label: "Monitoring since ledger", format: formatInteger },
  historyStartLedger: { label: "History from ledger", format: formatInteger },
  observationAgeMs: { label: "Observation age", format: formatMilliseconds },
  progressAgeMs: { label: "Progress age", format: formatMilliseconds },
  networkVerified: { label: "Network verified", format: bool("Yes", "No") },
  discoveryComplete: { label: "Discovery complete", format: bool("Yes", "No") },
  partialHistory: { label: "Partial history", format: bool("Yes", "No") },
  metadataMatches: { label: "Metadata", format: bool("Verified", "Mismatch") },
  mode: { label: "Pricing mode", format: oracleModeLabel },
  ready: { label: "Ready", format: bool("Yes", "No") },
  rpcVerified: { label: "RPC verified", format: bool("Yes", "No") },
};

/** The most useful (up to 3) detail keys per check kind, in display order. */
function primaryKeys(check: Pick<Check, "key" | "category">): string[] {
  const { key } = check;
  if (key.startsWith("rpc:")) return ["latestLedger", "ageSeconds", "lagLedgers"];
  if (key === "indexer") return ["indexedLedger", "lagLedgers", "observationAgeMs"];
  if (key.startsWith("events:")) return ["scannedThroughLedger", "monitoringStartLedger"];
  if (key.endsWith(":primary") || key.endsWith(":secondary")) {
    return key.startsWith("oracle:") ? ["oracle", "ageSeconds", "maxAgeSeconds", "metadataMatches"] : [];
  }
  if (key.startsWith("oracle:")) return ["mode", "price", "redemptionPrice", "ageSeconds", "maxAgeSeconds"];
  if (key.startsWith("bot:")) return ["ready", "progressAgeMs", "lagLedgers"];
  if (key.endsWith(":collateral-ratio"))
    return ["collateralRatio", "criticalCollateralRatio", "shutdownCollateralRatio"];
  if (key.endsWith(":debt-cap")) return ["utilizationBps", "debt", "debtCap"];
  if (key.endsWith(":sp-coverage")) return ["coverageBps", "deposits", "minimumCoverageBps"];
  if (key.endsWith(":shutdown")) return ["shutdownAt"];
  if (key.endsWith(":minting")) return ["mintingDebtAllowed"];
  return [];
}

function render(key: string, value: DetailValue, network: Network | null): DetailRow {
  if (key === "oracle" && typeof value === "string") {
    // Source contract ID: shortened, full value in the title, linked only when
    // it is a well-formed contract ID.
    const href = explorerContractUrl(network, value);
    if (isContractId(value)) {
      return { label: "Source contract", value: shortContractId(value), title: value, ...(href ? { href } : {}) };
    }
    return { label: "Source contract", value };
  }
  const spec = Object.hasOwn(SPECS, key) ? SPECS[key] : undefined;
  const formatted = spec ? spec.format(value) : null;
  if (spec && formatted !== null) return { label: spec.label, value: formatted };
  // Unknown key, or a known key with an unexpected value: show it raw.
  return { label: key, value: value === null ? "null" : String(value) };
}

export function formatDetails(
  check: Pick<Check, "key" | "category" | "details">,
  network: Network | null = null,
): {
  primary: DetailRow[];
  rest: DetailRow[];
} {
  const primaryList = primaryKeys(check).filter((key) => key in check.details);
  const primary = primaryList.map((key) => render(key, check.details[key] as DetailValue, network));
  const rest = Object.entries(check.details)
    .filter(([key]) => !primaryList.includes(key))
    .map(([key, value]) => render(key, value, network));
  return { primary, rest };
}
