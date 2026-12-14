import type {
  Check,
  CheckStatus,
  Details,
  EventSeverity,
  Incident,
  MonitorEvent,
  MonitorStatus,
} from "./types.ts";

export class ValidationError extends Error {}

const STATUSES: readonly CheckStatus[] = ["ok", "warning", "critical", "unknown"];
const SEVERITIES: readonly EventSeverity[] = ["info", "warning", "critical"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string") throw new ValidationError(`${what} must be a string`);
  return value;
}

function requireTimestamp(value: unknown, what: string): string {
  const text = requireString(value, what);
  if (Number.isNaN(Date.parse(text))) throw new ValidationError(`${what} is not a date`);
  return text;
}

/** An unrecognised status is shown as "unknown": never as healthy. */
function toStatus(value: unknown): CheckStatus {
  return STATUSES.includes(value as CheckStatus) ? (value as CheckStatus) : "unknown";
}

function toDetails(value: unknown): Details {
  const out: Details = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || ["string", "number", "boolean"].includes(typeof entry)) {
      out[key] = entry as Details[string];
    } else {
      // Nested/unexpected values are kept as text so they still render safely.
      out[key] = JSON.stringify(entry) ?? String(entry);
    }
  }
  return out;
}

function toCheck(value: unknown, what: string): Check {
  if (!isRecord(value)) throw new ValidationError(`${what} must be an object`);
  return {
    key: requireString(value.key, `${what}.key`),
    category: typeof value.category === "string" ? value.category : "",
    status: toStatus(value.status),
    summary: requireString(value.summary, `${what}.summary`),
    observedAt: requireTimestamp(value.observedAt, `${what}.observedAt`),
    details: toDetails(value.details),
    ...(typeof value.evidence === "string" ? { evidence: value.evidence } : {}),
    ...(typeof value.notify === "boolean" ? { notify: value.notify } : {}),
  };
}

/** Strict on the envelope and each check; any violation is an unavailable status. */
export function parseStatus(input: unknown): MonitorStatus {
  if (!isRecord(input)) throw new ValidationError("status must be an object");
  if (typeof input.fresh !== "boolean") throw new ValidationError("fresh must be a boolean");
  if (!Array.isArray(input.checks)) throw new ValidationError("checks must be an array");
  const checks = input.checks.map((check, index) => toCheck(check, `checks[${index}]`));

  // Incidents are secondary information: skip malformed rows instead of
  // discarding a good status payload.
  const incidents: Incident[] = [];
  if (Array.isArray(input.incidents)) {
    for (const raw of input.incidents) {
      if (!isRecord(raw) || typeof raw.key !== "string") continue;
      if (typeof raw.openedAt !== "string" || Number.isNaN(Date.parse(raw.openedAt))) continue;
      const check = isRecord(raw.check) ? raw.check : {};
      incidents.push({
        key: raw.key,
        status: toStatus(check.status),
        summary: typeof check.summary === "string" ? check.summary : "",
        openedAt: raw.openedAt,
        healthySince: typeof raw.healthySince === "string" ? raw.healthySince : null,
      });
    }
  }

  return {
    status: requireString(input.status, "status"),
    generatedAt: requireTimestamp(input.generatedAt, "generatedAt"),
    lastCycleAt:
      typeof input.lastCycleAt === "string" && !Number.isNaN(Date.parse(input.lastCycleAt))
        ? input.lastCycleAt
        : null,
    fresh: input.fresh,
    reasons: Array.isArray(input.reasons)
      ? input.reasons.filter((reason): reason is string => typeof reason === "string")
      : [],
    checks,
    incidents,
  };
}

/** Strict on the envelope; malformed individual events are dropped. */
export function parseEvents(input: unknown): MonitorEvent[] {
  if (!isRecord(input) || !Array.isArray(input.events)) {
    throw new ValidationError("events must be an array");
  }
  const events: MonitorEvent[] = [];
  for (const raw of input.events) {
    if (!isRecord(raw)) continue;
    if (typeof raw.id !== "string" || typeof raw.summary !== "string") continue;
    if (typeof raw.observedAt !== "string" || Number.isNaN(Date.parse(raw.observedAt))) continue;
    events.push({
      id: raw.id,
      category: typeof raw.category === "string" ? raw.category : "",
      severity: SEVERITIES.includes(raw.severity as EventSeverity)
        ? (raw.severity as EventSeverity)
        : "info",
      summary: raw.summary,
      observedAt: raw.observedAt,
      details: toDetails(raw.details),
    });
  }
  return events;
}
