import { expect, it } from "vitest";
import { ORDERING_QUERY, readOrderingCandidates } from "../query/ordering";
const now = Date.now(), at = new Date(now).toISOString();
const result = () => ({ indexerState: { discoveryComplete: true, indexedLedger: 99, lastSuccessfulReadAt: at },
  previous: { nodes: [{ troveId: 0xffff_ffff, observedLedger: 100, observedAt: at }] }, next: { nodes: [] } });
it("accepts full-u32 IDs and an absent tail neighbor", () => {
  expect(readOrderingCandidates(result(), 100, now)).toEqual({ previous_id: 0xffff_ffff, next_id: undefined });
});
it("rejects incomplete discovery, including an empty candidate set", () => {
  const r = result(); r.indexerState.discoveryComplete = false; r.previous.nodes = [];
  expect(() => readOrderingCandidates(r, 100, now)).toThrow("incomplete");
});
it("accepts SubQuery UTC timestamps without a timezone suffix", () => {
  const r = result(); r.indexerState.lastSuccessfulReadAt = at.replace(/Z$/, "");
  r.previous.nodes[0].observedAt = at.replace(/Z$/, "");
  expect(readOrderingCandidates(r, 100, now).previous_id).toBe(0xffff_ffff);
});
it("rejects stale nodes even when the indexer's latest successful read is fresh", () => {
  const r = result(); r.previous.nodes[0].observedLedger = 1;
  expect(() => readOrderingCandidates(r, 100, now)).toThrow("candidate");
});
it("queries both sides of the equal-rate ID boundary and excludes removed IDs", () => {
  expect(ORDERING_QUERY).toContain("lessThan: $insertId");
  expect(ORDERING_QUERY).toContain("greaterThanOrEqualTo: $insertId");
  expect(ORDERING_QUERY.match(/notIn: \$exclude/g)).toHaveLength(2);
});
