// Shapes of the monitor's public read-only API (see bot/src/monitoring/types.ts
// and store.ts in this repository). Everything here is untrusted data.

export type CheckStatus = "ok" | "warning" | "critical" | "unknown";
export type DetailValue = string | number | boolean | null;
export type Details = Record<string, DetailValue>;

export type Check = {
  key: string;
  category: string;
  status: CheckStatus;
  summary: string;
  observedAt: string;
  details: Details;
  /** Opaque change token from the monitor; "unconfigured" = no coverage set up. */
  evidence?: string;
  /** false = the monitor deliberately does not alert on this check. */
  notify?: boolean;
};

export type Incident = {
  key: string;
  status: CheckStatus;
  summary: string;
  openedAt: string;
  healthySince: string | null;
};

export type MonitorStatus = {
  status: string;
  generatedAt: string;
  lastCycleAt: string | null;
  fresh: boolean;
  reasons: string[];
  checks: Check[];
  incidents: Incident[];
};

export type EventSeverity = "info" | "warning" | "critical";

export type MonitorEvent = {
  id: string;
  category: string;
  severity: EventSeverity;
  summary: string;
  observedAt: string;
  details: Details;
};
