import { Contract, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { TtlRestorationPlanner } from "../src/ttl/domain/restoration-plan.js";
import type { TtlAuditSnapshot, TtlObservation } from "../src/ttl/domain/ttl-target.js";

const instanceKey = new Contract(
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
).getFootprint();
const codeKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) }),
);

function observation(
  id: string,
  ledgerKey: xdr.LedgerKey,
  overrides: Partial<TtlObservation> = {},
): TtlObservation {
  return {
    id,
    kind: "contract_instance",
    ledgerKeyXdr: ledgerKey.toXDR("base64"),
    contractId: null,
    wasmHash: null,
    roles: ["test"],
    branchIds: [],
    expectedWasmHash: null,
    latestLedger: 100n,
    liveUntilLedger: null,
    remainingLedgers: null,
    state: "missing",
    actualWasmHash: null,
    ...overrides,
  };
}

function snapshot(targets: TtlObservation[]): TtlAuditSnapshot {
  return {
    observedAt: "2026-09-11T10:00:00.000Z",
    latestLedger: 100n,
    staticInventoryComplete: true,
    persistentCoverage: "complete",
    productionReady: false,
    blockers: targets.map((target) => `${target.id} is missing`),
    targets,
  };
}

describe("TTL restoration plan", () => {
  it("builds a deterministic exact plan only from explicitly selected missing targets", () => {
    const targets = [
      observation("instance:b", instanceKey),
      observation("code:a", codeKey, { kind: "contract_code" }),
    ];
    const planner = new TtlRestorationPlanner(2, 1_000, () => new Date("2026-09-11T11:00:00Z"));
    const first = planner.plan(snapshot(targets), ["instance:b", "code:a"]);
    const second = planner.plan(snapshot(targets), ["code:a", "instance:b"]);

    expect(first.targets.map((target) => target.id)).toEqual(["code:a", "instance:b"]);
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.generatedAt).toBe("2026-09-11T11:00:00.000Z");
    expect(first.footprintBytes).toBe(
      Buffer.from(instanceKey.toXDR("base64"), "base64").length +
        Buffer.from(codeKey.toXDR("base64"), "base64").length,
    );
  });

  it("rejects implicit, duplicate, unknown, live, and oversized restoration scope", () => {
    const missing = observation("instance:missing", instanceKey);
    const live = observation("code:live", codeKey, {
      kind: "contract_code",
      state: "healthy",
      liveUntilLedger: 1_000n,
      remainingLedgers: 900n,
    });
    const current = snapshot([missing, live]);
    const planner = new TtlRestorationPlanner(2, 1_000);

    expect(() => planner.plan(current, [])).toThrow(/at least one explicit target ID/);
    expect(() => planner.plan(current, [missing.id, missing.id])).toThrow(/must be unique/);
    expect(() => planner.plan(current, ["unknown"])).toThrow(/unknown TTL restoration target/);
    expect(() => planner.plan(current, [live.id])).toThrow(/healthy, not missing/);
    expect(() =>
      planner.plan(
        snapshot([
          observation("instance:wrong-ledger", instanceKey, {
            latestLedger: 99n,
          }),
        ]),
        ["instance:wrong-ledger"],
      ),
    ).toThrow(/inconsistent audit ledger/);
    expect(() =>
      planner.plan(
        snapshot([
          observation("instance:bad-missing", instanceKey, {
            liveUntilLedger: 500n,
            remainingLedgers: 400n,
          }),
        ]),
        ["instance:bad-missing"],
      ),
    ).toThrow(/inconsistent missing-state metadata/);
    expect(() => new TtlRestorationPlanner(1, 1_000).plan(current, [missing.id, live.id])).toThrow(
      /key limit/,
    );
    expect(() => new TtlRestorationPlanner(2, 1).plan(current, [missing.id])).toThrow(
      /footprint byte limit/,
    );
  });

  it("requires complete persistent coverage and an unambiguous ledger-key identity", () => {
    const persistent = observation("persistent:7", instanceKey, {
      kind: "persistent_contract_data",
    });
    const incomplete = { ...snapshot([persistent]), persistentCoverage: "incomplete" as const };
    const planner = new TtlRestorationPlanner(2, 1_000);

    expect(() => planner.plan(incomplete, [persistent.id])).toThrow(/complete inventory coverage/);
    expect(() =>
      planner.plan(snapshot([persistent, observation("instance:same-key", instanceKey)]), [
        persistent.id,
        "instance:same-key",
      ]),
    ).toThrow(/duplicate ledger key/);
  });
});
