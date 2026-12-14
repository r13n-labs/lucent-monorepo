import { describe, expect, it } from "vitest";
import { parseEvents, parseStatus, ValidationError } from "./validate.ts";

const goodCheck = { key: "rpc:0", category: "rpc", status: "ok", summary: "fine", observedAt: "2026-11-23T10:00:00.000Z", evidence: "1", details: { latestLedger: 1 } };
const good = {
  status: "ready", generatedAt: "2026-11-23T10:00:00.000Z", lastCycleAt: "2026-11-23T09:59:50.000Z", fresh: true, reasons: [],
  checks: [goodCheck], incidents: [], outbox: { pending: 0 }, deliveryEnabled: false,
};

describe("parseStatus", () => {
  it("accepts the real shape and ignores extra fields", () => {
    const s = parseStatus(good);
    expect(s.checks).toHaveLength(1);
    expect(s.fresh).toBe(true);
  });
  it("keeps evidence and notify when well-typed, drops them otherwise", () => {
    const [a, b] = parseStatus({ ...good, checks: [{ ...goodCheck, evidence: "unconfigured", notify: false }, { ...goodCheck, evidence: 5, notify: "no" }] }).checks;
    expect(a).toMatchObject({ evidence: "unconfigured", notify: false });
    expect(b).not.toHaveProperty("evidence");
    expect(b).not.toHaveProperty("notify");
  });
  it.each([
    ["null", null], ["string", "nope"], ["array", []], ["number", 1],
    ["missing checks", { ...good, checks: undefined }],
    ["checks not array", { ...good, checks: {} }],
    ["fresh not boolean", { ...good, fresh: "true" }],
    ["bad generatedAt", { ...good, generatedAt: "yesterday-ish" }],
    ["missing status", { ...good, status: undefined }],
    ["check without key", { ...good, checks: [{ ...goodCheck, key: 5 }] }],
    ["check not object", { ...good, checks: ["x"] }],
    ["check without summary", { ...good, checks: [{ ...goodCheck, summary: undefined }] }],
  ])("rejects malformed response: %s", (_name, input) => {
    expect(() => parseStatus(input)).toThrow(ValidationError);
  });
  it("treats an unrecognised check status as unknown, never ok", () => {
    expect(parseStatus({ ...good, checks: [{ ...goodCheck, status: "fine!" }] }).checks[0]?.status).toBe("unknown");
  });
  it("coerces nested detail values to text", () => {
    const s = parseStatus({ ...good, checks: [{ ...goodCheck, details: { nested: { a: 1 }, ok: true } }] });
    expect(s.checks[0]?.details).toEqual({ nested: '{"a":1}', ok: true });
  });
  it("skips malformed incidents but keeps the payload", () => {
    const s = parseStatus({ ...good, incidents: [{ key: "a", check: { status: "warning", summary: "w" }, openedAt: "2026-11-23T10:00:00Z" }, { key: 1 }, null, { key: "b", openedAt: "garbage" }] });
    expect(s.incidents).toEqual([{ key: "a", status: "warning", summary: "w", openedAt: "2026-11-23T10:00:00Z", healthySince: null }]);
  });
  it("tolerates a missing lastCycleAt", () => {
    expect(parseStatus({ ...good, lastCycleAt: null }).lastCycleAt).toBeNull();
  });
});

describe("parseEvents", () => {
  const event = { id: "e1", category: "admin", severity: "info", summary: "Lucent x", observedAt: "2026-11-23T10:00:00Z", details: { ledger: 5, transactionHash: "a".repeat(64) } };
  it("parses events", () => {
    expect(parseEvents({ events: [event] })).toHaveLength(1);
    expect(parseEvents({ events: [] })).toEqual([]);
  });
  it("rejects a malformed envelope and drops malformed rows", () => {
    expect(() => parseEvents({})).toThrow(ValidationError);
    expect(() => parseEvents(null)).toThrow(ValidationError);
    expect(parseEvents({ events: [event, { id: 1 }, "x", { ...event, observedAt: "nope" }] })).toHaveLength(1);
  });
  it("normalises unknown severity to info", () => {
    expect(parseEvents({ events: [{ ...event, severity: "boom" }] })[0]?.severity).toBe("info");
  });
});
