import { rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { combineEventImpacts } from "../src/liquidation/domain/protocol-event.js";
import { EventCursorGapError } from "../src/liquidation/ports/event-source.js";
import { StellarEventSource } from "../src/liquidation/stellar/event-source.js";
import { classifyEventTopics } from "../src/liquidation/stellar/event-source.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import { branch } from "./helpers.js";

describe("Soroban event classification", () => {
  it.each(["price_feed", "oracle"])("normalizes %s failure events", (topic) => {
    expect(classifyEventTopics([topic, "terminal_failure"])).toEqual({
      family: "price_feed",
      action: "terminal_failure",
      troveId: null,
    });
    expect(classifyEventTopics(["branch", `${topic}_failure`])).toEqual({
      family: "branch",
      action: "price_feed_failure",
      troveId: null,
    });
  });

  it("extracts typed Lucent families and u32 trove IDs", () => {
    expect(classifyEventTopics(["trove", "updated", "42"])).toEqual({
      family: "trove",
      action: "updated",
      troveId: 42,
    });
    expect(classifyEventTopics(["stability_pool", "offset"])).toEqual({
      family: "stability-pool",
      action: "offset",
      troveId: null,
    });
    expect(classifyEventTopics(["upgrade", "execute", "hash"])).toEqual({
      family: "upgrade",
      action: "execute",
      troveId: null,
    });
    expect(classifyEventTopics(["active_pool", "roles_bound"])).toEqual({
      family: "roles",
      action: "roles_bound",
      troveId: null,
    });
    expect(classifyEventTopics(["surplus", "roles"])).toEqual({
      family: "roles",
      action: "roles",
      troveId: null,
    });
    expect(classifyEventTopics(["branch", "activated"], "collateral-registry")).toEqual({
      family: "registry",
      action: "activated",
      troveId: null,
    });
  });

  it("maps event families to bounded incremental or full reconciliation", () => {
    const base = {
      id: "1",
      ledger: 1n,
      closedAt: "now",
      contractId: "contract",
      transactionHash: "hash",
      topics: [],
    };
    const impact = combineEventImpacts([
      { ...base, family: "trove", action: "updated", troveId: 7 },
      { ...base, id: "2", family: "price_feed", action: "price", troveId: null },
    ]);
    expect(impact).toMatchObject({
      troveIds: [7],
      refreshPolicy: true,
      fullReconciliation: false,
      blockCompatibility: false,
    });

    expect(
      combineEventImpacts([{ ...base, family: "upgrade", action: "execute", troveId: null }]),
    ).toMatchObject({
      fullReconciliation: true,
      compatibilityCheck: true,
      blockCompatibility: true,
    });
  });
});

afterEach(() => vi.restoreAllMocks());

describe("mainnet event replay", () => {
  it("keeps scanning sparse pages and checkpoints only the ledgers already covered", async () => {
    const cursor = `${(65933198n << 32n) + 4294967295n}-4294967295`;
    vi.spyOn(rpc.Server.prototype, "getEvents").mockResolvedValue({
      events: [],
      cursor,
      oldestLedger: 65883984,
      latestLedger: 66004985,
      latestLedgerCloseTime: "1000",
      oldestLedgerCloseTime: "500",
    });
    const source = new StellarEventSource(new RpcPool(["http://rpc.invalid"]), 100);
    expect(await source.readPage(branch, { startLedger: 65923199n })).toMatchObject({
      events: [],
      fullPage: true,
      checkpoint: { cursor, ledger: 65933198n },
    });
  });
});

describe("event retention classification", () => {
  it("does not mistake a malformed page for a gap inside AggregateError", async () => {
    vi.spyOn(rpc.Server.prototype, "getEvents").mockResolvedValue({
      events: [],
      oldestLedger: 1,
      latestLedger: 100,
    } as unknown as rpc.Api.GetEventsResponse);
    const source = new StellarEventSource(
      new RpcPool(["http://first.invalid", "http://second.invalid"]),
      10,
    );
    await expect(
      source.readPage(branch, { cursor: "saved", checkpointLedger: 50n }),
    ).rejects.toBeInstanceOf(AggregateError);
  });
  it.each([0, 1])(
    "keeps mixed retention and transient endpoint failures retryable (order %s)",
    async (order) => {
      const stub = vi.spyOn(rpc.Server.prototype, "getEvents");
      const gap = {
        code: -32600,
        message: "startLedger must be within the ledger range: 100 - 200",
      };
      const transient = new Error("timeout while fetching cursor");
      stub
        .mockRejectedValueOnce(order ? transient : gap)
        .mockRejectedValueOnce(order ? gap : transient);
      const source = new StellarEventSource(
        new RpcPool(["http://first.invalid", "http://second.invalid"]),
        10,
      );
      await expect(source.readPage(branch, { startLedger: 50n })).rejects.toBeInstanceOf(
        AggregateError,
      );
    },
  );
  it("classifies only explicit out-of-retention failures on all available RPCs", async () => {
    vi.spyOn(rpc.Server.prototype, "getEvents").mockRejectedValue({
      code: -32600,
      message: "startLedger must be within the ledger range: 100 - 200",
    });
    const source = new StellarEventSource(
      new RpcPool(["http://first.invalid", "http://second.invalid"]),
      10,
    );
    await expect(
      source.readPage(branch, { cursor: "saved", checkpointLedger: 50n }),
    ).rejects.toBeInstanceOf(EventCursorGapError);
  });
  it("recognizes a legacy cursor without a ledger using a captured live testnet error", async () => {
    // Read-only getEvents cursor query on soroban-testnet.stellar.org, 2026-10-01.
    vi.spyOn(rpc.Server.prototype, "getEvents").mockRejectedValue({
      code: -32600,
      message: "startLedger must be within the ledger range: 4847117 - 4968076",
    });
    const source = new StellarEventSource(new RpcPool(["http://first.invalid"]), 10);
    await expect(
      source.readPage(branch, { cursor: "0000000004294967296-0000000000" }),
    ).rejects.toBeInstanceOf(EventCursorGapError);
  });
  it.each(["opaque-cursor", "9223372036854775808-0", "4294967296-4294967296"])(
    "keeps an unknown or invalid cursor %s retryable without a checkpoint",
    async (cursor) => {
      vi.spyOn(rpc.Server.prototype, "getEvents").mockRejectedValue({
        code: -32600,
        message: "startLedger must be within the ledger range: 100 - 200",
      });
      const source = new StellarEventSource(new RpcPool(["http://first.invalid"]), 10);
      await expect(source.readPage(branch, { cursor })).rejects.toBeInstanceOf(AggregateError);
    },
  );
  it("uses the cursor's actual ledger to avoid mistaking an ahead-of-head cursor for a gap", async () => {
    vi.spyOn(rpc.Server.prototype, "getEvents").mockRejectedValue({
      code: -32600,
      message: "startLedger must be within the ledger range: 100 - 200",
    });
    const source = new StellarEventSource(new RpcPool(["http://first.invalid"]), 10);
    await expect(
      source.readPage(branch, { cursor: `${250n << 32n}-0`, checkpointLedger: 1n }),
    ).rejects.toBeInstanceOf(AggregateError);
  });
  it("retries an ahead-of-head ledger instead of jumping forward", async () => {
    vi.spyOn(rpc.Server.prototype, "getEvents").mockRejectedValue({
      code: -32600,
      message: "startLedger must be within the ledger range: 100 - 200",
    });
    const source = new StellarEventSource(new RpcPool(["http://first.invalid"]), 10);
    await expect(source.readPage(branch, { startLedger: 250n })).rejects.toBeInstanceOf(
      AggregateError,
    );
  });
});
