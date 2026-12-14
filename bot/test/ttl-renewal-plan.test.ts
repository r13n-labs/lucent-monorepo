import { describe, expect, it } from "vitest";

import { TtlRenewalPlanner } from "../src/ttl/domain/renewal-plan.js";
import type { TtlAuditSnapshot, TtlObservation } from "../src/ttl/domain/ttl-target.js";

function target(id: string, remaining: bigint, kind: TtlObservation["kind"]): TtlObservation {
  return {
    id,
    kind,
    ledgerKeyXdr: Buffer.from(`key-${id}`).toString("base64"),
    contractId: kind === "contract_code" ? null : id,
    wasmHash: kind === "contract_code" ? id : null,
    roles: [id],
    branchIds: ["xlm"],
    expectedWasmHash: null,
    actualWasmHash: null,
    latestLedger: 100n,
    liveUntilLedger: 100n + remaining,
    remainingLedgers: remaining,
    state: remaining <= 100n ? "critical" : remaining <= 200n ? "renewal" : "healthy",
  };
}

function snapshot(targets: TtlObservation[]): TtlAuditSnapshot {
  return {
    observedAt: "2026-09-10T00:00:00.000Z",
    latestLedger: 100n,
    staticInventoryComplete: true,
    persistentCoverage: "not-implemented",
    productionReady: false,
    blockers: [],
    targets,
  };
}

describe("TTL renewal planner", () => {
  it("selects only eligible targets and packs them deterministically", () => {
    const planner = new TtlRenewalPlanner(200n, 1_000, 2, 1_000);
    const plan = planner.plan(
      snapshot([
        target("healthy", 201n, "contract_instance"),
        target("asset", 100n, "asset_instance"),
        target("code", 100n, "contract_code"),
        target("instance", 50n, "contract_instance"),
      ]),
    );

    expect(plan.candidateCount).toBe(3);
    expect(plan.batches).toHaveLength(2);
    expect(plan.batches[0]?.targets.map((value) => value.id)).toEqual(["instance", "code"]);
    expect(plan.batches[1]?.targets.map((value) => value.id)).toEqual(["asset"]);
    expect(plan.batches.every((batch) => /^[a-f0-9]{64}$/.test(batch.fingerprint))).toBe(true);
  });

  it("splits a batch deterministically without changing its target order", () => {
    const planner = new TtlRenewalPlanner(200n, 1_000, 10, 1_000);
    const batch = planner.plan(
      snapshot([
        target("one", 10n, "contract_instance"),
        target("two", 20n, "contract_instance"),
        target("three", 30n, "contract_instance"),
      ]),
    ).batches[0];
    if (!batch) throw new Error("expected a renewal batch");
    const [left, right] = planner.split(batch);
    expect([...left.targets, ...right.targets].map((value) => value.id)).toEqual(
      batch.targets.map((value) => value.id),
    );
    expect(left.targets).toHaveLength(2);
    expect(right.targets).toHaveLength(1);
  });

  it("fails closed for missing or incompatible static targets", () => {
    const planner = new TtlRenewalPlanner(200n, 1_000, 10, 1_000);
    const missing = target("missing", 0n, "contract_instance");
    missing.state = "missing";
    missing.remainingLedgers = null;
    expect(() => planner.plan(snapshot([missing]))).toThrow(/missing/);
  });
});
