import type { Incident, MonitorStatus } from "./types.ts";

export type IncidentRow = Incident & { recovering: boolean };

const RANK = { critical: 0, warning: 1, recovering: 2 } as const;

/**
 * Incidents worth showing. "unknown" incidents (unconfigured or unverifiable
 * coverage) stay visible in their check group only. An incident is
 * "recovering" when the monitor has seen healthy samples (healthySince) or its
 * current check is already ok; the monitor keeps it open for a recovery dwell.
 * Order: critical, warning, recovering; each oldest-open first.
 */
export function incidentRows(status: MonitorStatus): IncidentRow[] {
  const current = new Map(status.checks.map((check) => [check.key, check.status]));
  const rows: IncidentRow[] = [];
  for (const incident of status.incidents) {
    if (incident.status !== "warning" && incident.status !== "critical") continue;
    const recovering = incident.healthySince !== null || current.get(incident.key) === "ok";
    rows.push({ ...incident, recovering });
  }
  const rank = (row: IncidentRow) => (row.recovering ? RANK.recovering : RANK[row.status as "critical" | "warning"]);
  return rows.sort((a, b) => rank(a) - rank(b) || Date.parse(a.openedAt) - Date.parse(b.openedAt));
}
