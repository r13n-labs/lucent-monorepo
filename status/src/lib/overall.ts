import type { Check, MonitorStatus } from "./types.ts";

export type OverallKind =
  | "unavailable"
  | "stale"
  | "critical"
  | "degraded"
  | "partial"
  | "operational"
  | "empty";

export type Overall = {
  kind: OverallKind;
  title: string;
  /** Maps to the frontend's lucent-risk data-risk tint; undefined = neutral. */
  risk: "safe" | "caution" | "danger" | undefined;
  counts: { critical: number; warning: number; unknown: number; notMonitored: number };
};

const COPY: Record<OverallKind, { title: string; risk: Overall["risk"] }> = {
  unavailable: { title: "Status unavailable", risk: undefined },
  stale: { title: "Monitor data is stale", risk: undefined },
  critical: { title: "Major issue", risk: "danger" },
  degraded: { title: "Degraded", risk: "caution" },
  partial: { title: "Operational — some checks could not be verified", risk: "safe" },
  operational: { title: "All systems operational", risk: "safe" },
  empty: { title: "No checks reported", risk: undefined },
};

/**
 * An `unknown` check that is simply not set up (no indexer, no watched
 * accounts, no bot targets) is "not monitored", not a fault. Anything else that
 * is unknown is a genuine "could not verify".
 */
export function isNotMonitored(check: Pick<Check, "status" | "evidence" | "notify">): boolean {
  return check.status === "unknown" && (check.evidence === "unconfigured" || check.notify === false);
}

/**
 * Priority order: API unreachable, stale monitor, critical, warning, unknown
 * coverage, all ok. The API's own `status: "not-ready"` is deliberately not
 * used: it is also reported for merely unconfigured coverage.
 */
export function deriveOverall(input: {
  apiError: boolean;
  status: MonitorStatus | null;
}): Overall {
  const counts = { critical: 0, warning: 0, unknown: 0, notMonitored: 0 };
  for (const check of input.status?.checks ?? []) {
    if (check.status === "critical") counts.critical += 1;
    else if (check.status === "warning") counts.warning += 1;
    else if (isNotMonitored(check)) counts.notMonitored += 1;
    else if (check.status === "unknown") counts.unknown += 1;
  }
  let kind: OverallKind;
  if (input.apiError || !input.status) kind = "unavailable";
  else if (!input.status.fresh) kind = "stale";
  else if (counts.critical > 0) kind = "critical";
  else if (counts.warning > 0) kind = "degraded";
  else if (counts.unknown > 0) kind = "partial";
  else if (input.status.checks.length === 0) kind = "empty";
  else kind = "operational";
  const copy = COPY[kind];
  const title =
    kind === "operational" && counts.notMonitored > 0 ? "All monitored systems operational" : copy.title;
  return { kind, ...copy, title, counts };
}
