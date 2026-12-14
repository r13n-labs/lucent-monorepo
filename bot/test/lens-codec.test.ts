import { Keypair, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import {
  LensDecodeError,
  LensFieldError,
  decodeLiquidationView,
  decodeRedemptionView,
  liquidationViewArguments,
  redemptionViewArguments,
  requireValue,
} from "../src/shared/stellar/lens/lens-codec.js";
import {
  failed,
  liquidationView,
  matchingLiquidationValues,
  ok,
  redemptionView,
  u32,
} from "./lens-fixtures.js";

const guardian = Keypair.random().publicKey();
const contract = (seed: number) => Buffer.alloc(32, seed);
const contractId = (seed: number) => StrKey.encodeContract(contract(seed));

const values = matchingLiquidationValues({
  ledgerSequence: 123,
  price: 1_000_000_000_000_000n,
  liveNow: 1_700_000_000n,
  pauseGuardian: guardian,
});

describe("lens argument encoding", () => {
  it("encodes the liquidation targets as a struct with ascending symbol keys", () => {
    const [targets] = liquidationViewArguments({
      branchManager: contractId(1),
      troveManager: contractId(2),
      sortedTroves: contractId(3),
      priceFeed: contractId(4),
      stabilityPool: contractId(5),
    });
    const entries = targets?.map();
    expect(entries?.map((entry) => entry.key().sym().toString())).toEqual([
      "branch_manager",
      "price_feed",
      "sorted_troves",
      "stability_pool",
      "trove_manager",
    ]);
    expect(scValToNative(targets ?? xdr.ScVal.scvVoid())).toEqual({
      branch_manager: contractId(1),
      trove_manager: contractId(2),
      sorted_troves: contractId(3),
      price_feed: contractId(4),
      stability_pool: contractId(5),
    });
  });

  it("encodes the redemption arguments in the contract's parameter order", () => {
    const args = redemptionViewArguments({
      registry: contractId(9),
      branches: [
        {
          token: contractId(1),
          branchManager: contractId(2),
          troveManager: contractId(3),
          sortedTroves: contractId(4),
        },
      ],
      requestedDebt: 10_000_000n,
      maxTargets: 8,
    });
    expect(args.map((arg) => arg.switch().name)).toEqual([
      "scvAddress",
      "scvVec",
      "scvI128",
      "scvU32",
    ]);
    expect(scValToNative(args[2] ?? xdr.ScVal.scvVoid())).toBe(10_000_000n);
    expect(scValToNative(args[3] ?? xdr.ScVal.scvVoid())).toBe(8);
  });
});

describe("liquidation view decoding", () => {
  it("decodes every field of a healthy view", () => {
    const view = decodeLiquidationView(liquidationView(values));
    expect(view.lensVersion).toBe(1);
    expect(view.ledgerSequence).toBe(123);
    expect(view.shutdownTime).toEqual({ kind: "ok", value: 0n });
    expect(view.shutdownPrice).toEqual({ kind: "skipped" });
    expect(view.fetchedPrice).toEqual({
      kind: "ok",
      value: { newFailure: false, price: 1_000_000_000_000_000n, updatedAt: 1_700_000_000n },
    });
    expect(view.lastZombieTrove).toEqual({ kind: "ok", value: null });
    expect(view.pauseGuardian).toEqual({ kind: "ok", value: guardian });
    expect(view.stabilityPoolDeposits).toEqual({ kind: "ok", value: 500_000_0000000n });
  });

  it("decodes a zombie trove id and a shut-down branch", () => {
    const view = decodeLiquidationView(
      liquidationView({ ...values, lastZombieTrove: 7, shutdownTime: 99n, shutdownPrice: 5n }),
    );
    expect(view.lastZombieTrove).toEqual({ kind: "ok", value: 7 });
    expect(view.shutdownPrice).toEqual({ kind: "ok", value: 5n });
    expect(view.fetchedPrice).toEqual({ kind: "skipped" });
  });

  it("keeps a failed sub-read distinct from every value and from the other fields", () => {
    const view = decodeLiquidationView(
      liquidationView(values, {
        active_count: failed(5),
        last_zombie_trove: failed(4_294_967_295),
      }),
    );
    expect(view.activeCount).toEqual({ kind: "failed", code: 5 });
    expect(view.lastZombieTrove).toEqual({ kind: "failed", code: 4_294_967_295 });
    expect(view.bootstrapping).toEqual({ kind: "ok", value: false });
    expect(() => requireValue("active_count", view.activeCount)).toThrow(LensFieldError);
    expect(() => requireValue("shutdown_price", view.shutdownPrice)).toThrow(/was not read/);
  });

  it.each([
    ["a missing field", { lens_version: undefined }],
    ["an unknown read tag", { active_count: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Maybe")]) }],
    ["a bare value where a read is expected", { active_count: u32(1) }],
    ["an Ok without a payload", { active_count: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Ok")]) }],
    ["a payload of the wrong type", { active_count: ok(u32(1)) }],
    [
      "a Failed without a code",
      { active_count: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Failed")]) },
    ],
    [
      "a Skipped with a payload",
      { active_count: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Skipped"), u32(1)]) },
    ],
  ])("rejects %s", (_name, override) => {
    const overrides: Record<string, xdr.ScVal> = {};
    for (const [key, value] of Object.entries(override)) if (value) overrides[key] = value;
    const encoded = liquidationView(values, overrides);
    const decodedOrThrows = () =>
      decodeLiquidationView(
        _name === "a missing field"
          ? xdr.ScVal.scvMap(
              (encoded.map() ?? []).filter(
                (entry) => entry.key().sym().toString() !== "lens_version",
              ),
            )
          : encoded,
      );
    expect(decodedOrThrows).toThrow(LensDecodeError);
  });

  it("rejects a result that is not a struct", () => {
    expect(() => decodeLiquidationView(u32(1))).toThrow(LensDecodeError);
  });
});

describe("redemption view decoding", () => {
  const base = {
    ledgerSequence: 9,
    registryVersion: 1,
    starUsd: contractId(8),
    tokens: [contractId(1)],
    baseRate: 1n,
    decayedBaseRate: 2n,
    iterationLimit: 200,
    allocatedDebt: 10n,
    branch: {
      token: contractId(1),
      registered: {
        token: contractId(1),
        troveManager: contractId(2),
        troveNft: contractId(3),
        stabilityPool: contractId(4),
        borrowerOperations: contractId(5),
        activePool: contractId(6),
        branchManager: contractId(7),
      },
      active: true,
      price: 100n,
      totalDebt: 1_000n,
      unbackedDebt: 900n,
      feeFloor: 5n,
      redeemable: true,
      troves: [
        { id: 3, collateral: 50n, debt: 20n, rate: 7n, status: "Zombie" },
        { id: 1, collateral: 60n, debt: 30n, rate: 8n, status: "Active" },
      ],
      walkEnd: "Truncated" as const,
      ratePreview: 11n,
    },
  };

  it("decodes the registry, the branch and its walk", () => {
    const view = decodeRedemptionView(redemptionView(base));
    expect(view.registryVersion).toEqual({ kind: "ok", value: 1 });
    expect(view.tokens).toEqual({ kind: "ok", value: [contractId(1)] });
    expect(view.allocatedDebt).toEqual({ kind: "ok", value: 10n });
    const branch = view.branches[0];
    expect(branch?.state).toMatchObject({
      kind: "ok",
      value: { totalDebt: 1_000n, unbackedDebt: 900n, price: 100n, redeemable: true },
    });
    expect(branch?.walkEnd).toEqual({ kind: "truncated" });
    expect(branch?.targets.map((target) => target.troveId)).toEqual([3, 1]);
    expect(branch?.targets[0]?.trove).toMatchObject({
      kind: "ok",
      value: { status: "Zombie", entireDebt: 20n },
    });
    expect(branch?.ratePreview).toEqual({ kind: "ok", value: 11n });
  });

  it("decodes a skipped rate preview and a failed allocation", () => {
    const skippedRate = decodeRedemptionView(redemptionView({ ...base, allocatedDebt: 0n }));
    expect(skippedRate.branches[0]?.ratePreview).toEqual({ kind: "skipped" });
    const failedAllocation = decodeRedemptionView(
      redemptionView(base, { allocated_debt: failed(3) }),
    );
    expect(failedAllocation.allocatedDebt).toEqual({ kind: "failed", code: 3 });
  });

  it("rejects an unknown walk end", () => {
    const encoded = redemptionView(base);
    const branches = (encoded.map() ?? []).find(
      (entry) => entry.key().sym().toString() === "branches",
    );
    const branch = branches?.val().vec()?.[0];
    const broken = xdr.ScVal.scvMap(
      (branch?.map() ?? []).map((entry) =>
        entry.key().sym().toString() === "walk_end"
          ? new xdr.ScMapEntry({
              key: entry.key(),
              val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Sideways")]),
            })
          : entry,
      ),
    );
    expect(() =>
      decodeRedemptionView(redemptionView(base, { branches: xdr.ScVal.scvVec([broken]) })),
    ).toThrow(LensDecodeError);
  });
});
