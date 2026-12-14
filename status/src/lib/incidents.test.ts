import { describe, expect, it } from "vitest";
import { incidentRows } from "./incidents.ts";
import type { Check, CheckStatus, Incident, MonitorStatus } from "./types.ts";

const inc = (key: string, status: CheckStatus, openedAt = "2026-11-23T10:00:00Z", healthySince: string | null = null): Incident => ({
  key, status, summary: "s", openedAt, healthySince,
});
const check = (key: string, status: CheckStatus): Check => ({ key, category: "risk", status, summary: "s", observedAt: "2026-11-23T10:00:00Z", details: {} });
const status = (incidents: Incident[], checks: Check[] = []): MonitorStatus => ({
  status: "not-ready", generatedAt: "2026-11-23T10:00:00Z", lastCycleAt: null, fresh: true, reasons: [], checks, incidents,
});

describe("incidentRows", () => {
  it("drops unknown incidents", () => {
    expect(incidentRows(status([inc("a", "unknown"), inc("b", "warning")], [check("b", "warning")])).map((r) => r.key)).toEqual(["b"]);
  });
  it("is empty when only unknown incidents exist", () => {
    expect(incidentRows(status([inc("a", "unknown"), inc("b", "unknown")]))).toEqual([]);
  });
  it("marks a warning incident as recovering when its current check is ok", () => {
    const rows = incidentRows(status([inc("a", "warning")], [check("a", "ok")]));
    expect(rows[0]?.recovering).toBe(true);
  });
  it("marks an incident as recovering when healthySince is set", () => {
    const rows = incidentRows(status([inc("a", "critical", undefined, "2026-11-23T10:05:00Z")], [check("a", "critical")]));
    expect(rows[0]?.recovering).toBe(true);
  });
  it("keeps a still-failing incident as active", () => {
    expect(incidentRows(status([inc("a", "warning")], [check("a", "warning")]))[0]?.recovering).toBe(false);
  });
  it("orders critical, warning, recovering; oldest first within each", () => {
    const rows = incidentRows(status(
      [
        inc("rec", "critical", "2026-11-23T09:00:00Z", "2026-11-23T09:30:00Z"),
        inc("warn-new", "warning", "2026-11-23T10:00:00Z"),
        inc("warn-old", "warning", "2026-11-23T08:00:00Z"),
        inc("crit", "critical", "2026-11-23T10:30:00Z"),
      ],
      [check("rec", "critical"), check("warn-new", "warning"), check("warn-old", "warning"), check("crit", "critical")],
    ));
    expect(rows.map((r) => r.key)).toEqual(["crit", "warn-old", "warn-new", "rec"]);
  });
});
