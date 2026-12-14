import { describe, expect, it } from "vitest";
import { deriveOverall, isNotMonitored } from "./overall.ts";
import type { Check, CheckStatus, MonitorStatus } from "./types.ts";

const check = (status: CheckStatus, key = `k-${status}`): Check => ({
  key, category: "rpc", status, summary: "s", observedAt: "2026-11-23T10:00:00Z", details: {},
});
const status = (checks: Check[], fresh = true): MonitorStatus => ({
  status: checks.every((c) => c.status === "ok") ? "ready" : "not-ready",
  generatedAt: "2026-11-23T10:00:00Z", lastCycleAt: "2026-11-23T10:00:00Z",
  fresh, reasons: [], checks, incidents: [],
});

describe("overall state priority", () => {
  it("API unreachable wins over everything, even with last-good data", () => {
    expect(deriveOverall({ apiError: true, status: status([check("critical")]) }).kind).toBe("unavailable");
    expect(deriveOverall({ apiError: true, status: null }).title).toBe("Status unavailable");
    expect(deriveOverall({ apiError: false, status: null }).kind).toBe("unavailable");
  });
  it("stale beats critical/warning/unknown", () => {
    const o = deriveOverall({ apiError: false, status: status([check("critical"), check("warning")], false) });
    expect(o.kind).toBe("stale");
    expect(o.title).toBe("Monitor data is stale");
    expect(o.risk).toBeUndefined();
  });
  it("critical beats warning and unknown", () => {
    const o = deriveOverall({ apiError: false, status: status([check("ok"), check("warning"), check("unknown"), check("critical")]) });
    expect(o.kind).toBe("critical");
    expect(o.title).toBe("Major issue");
    expect(o.counts).toEqual({ critical: 1, warning: 1, unknown: 1, notMonitored: 0 });
  });
  it("warning beats unknown", () => {
    expect(deriveOverall({ apiError: false, status: status([check("warning"), check("unknown")]) }).title).toBe("Degraded");
  });
  it("unknown-only is a weaker 'operational' and is not red despite status not-ready", () => {
    const s = status([check("ok"), check("unknown")]);
    expect(s.status).toBe("not-ready");
    const o = deriveOverall({ apiError: false, status: s });
    expect(o.kind).toBe("partial");
    expect(o.title).toBe("Operational — some checks could not be verified");
    expect(o.risk).toBe("safe");
  });
  it("all ok is fully operational", () => {
    expect(deriveOverall({ apiError: false, status: status([check("ok")]) }).title).toBe("All systems operational");
  });
  it("no checks is not reported as green", () => {
    expect(deriveOverall({ apiError: false, status: status([]) }).kind).toBe("empty");
  });
  it("unconfigured / notify:false unknowns are 'not monitored', other unknowns are not", () => {
    expect(isNotMonitored({ status: "unknown", evidence: "unconfigured" })).toBe(true);
    expect(isNotMonitored({ status: "unknown", notify: false })).toBe(true);
    expect(isNotMonitored({ status: "unknown", evidence: "unavailable" })).toBe(false);
    expect(isNotMonitored({ status: "unknown" })).toBe(false);
    expect(isNotMonitored({ status: "ok", evidence: "unconfigured" })).toBe(false);
  });
  it("only not-monitored checks: all monitored systems operational, counted separately", () => {
    const o = deriveOverall({ apiError: false, status: status([check("ok"), { ...check("unknown", "indexer"), evidence: "unconfigured" }, { ...check("unknown", "bot:coverage"), notify: false }]) });
    expect(o.kind).toBe("operational");
    expect(o.title).toBe("All monitored systems operational");
    expect(o.risk).toBe("safe");
    expect(o.counts).toMatchObject({ unknown: 0, notMonitored: 2 });
  });
  it("a genuine unknown still gives the weaker banner, alongside not-monitored", () => {
    const o = deriveOverall({ apiError: false, status: status([check("ok"), { ...check("unknown", "a"), evidence: "unavailable" }, { ...check("unknown", "b"), evidence: "unconfigured" }]) });
    expect(o.kind).toBe("partial");
    expect(o.counts).toMatchObject({ unknown: 1, notMonitored: 1 });
  });
  it("all ok with nothing unconfigured keeps the plain title", () => {
    expect(deriveOverall({ apiError: false, status: status([check("ok")]) }).title).toBe("All systems operational");
  });
});
