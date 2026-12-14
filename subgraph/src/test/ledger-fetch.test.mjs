import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import project from "../../project.ts";

const require = createRequire(import.meta.url);
const { HANDLER_KINDS, MAX_EVENTS_LIMIT, assertSupportedProject, eventsLimit, fetchLedgerEvents, install, wrapLedger } =
  require("../../docker/stellar-ledger-fetch.cjs");

const SEQ = 100;
const ev = (id, txHash, ledger = SEQ, operationIndex = 0, contractId = "CLUCENT") =>
  ({ id, txHash, ledger, operationIndex, contractId, topic: [], value: null, ledgerClosedAt: "2026-11-26T00:00:00Z" });
const page = (events, cursor = `c-${events.at(-1)?.id ?? "end"}`) => ({ events, cursor, latestLedger: SEQ + 10 });

/** The traversal IndexerManager.indexBlockData uses to reach event handlers. */
function walkLikeIndexer({ block, transactions }) {
  const seen = [];
  for (const tx of transactions) {
    for (const op of tx.operations) {
      expect(op.effects).toEqual([]);
      for (const event of op.events) seen.push(event);
    }
  }
  return { block, seen };
}

/** Mirrors upstream StellarBlockWrapped and formatBlockUtil. */
class FakeBlockWrapped {
  constructor(block, transactions, operations, effects, events) {
    Object.assign(this, { block, transactions, operations, effects, events });
  }
}
const formatBlockUtil = (block) => ({ block, getHeader: () => ({ height: block.block.sequence }) });
const noProject = { LUCENT_PROJECT_MANIFEST: join(tmpdir(), "lucent-no-such-project.yaml") };

describe("Lucent ledger fetch: events", () => {
  it("defaults to the RPC maximum page size and validates overrides", () => {
    expect(eventsLimit({})).toBe(MAX_EVENTS_LIMIT);
    expect(eventsLimit({ LUCENT_RPC_EVENTS_LIMIT: "" })).toBe(MAX_EVENTS_LIMIT);
    expect(eventsLimit({ LUCENT_RPC_EVENTS_LIMIT: "500" })).toBe(500);
    for (const bad of ["0", "10001", "1.5", "x"]) {
      expect(() => eventsLimit({ LUCENT_RPC_EVENTS_LIMIT: bad })).toThrow(/LUCENT_RPC_EVENTS_LIMIT/);
    }
  });

  it("finishes an empty ledger with one bounded request", async () => {
    const getEvents = vi.fn().mockResolvedValueOnce(page([]));
    await expect(fetchLedgerEvents(getEvents, SEQ, 3)).resolves.toEqual([]);
    expect(getEvents).toHaveBeenCalledOnce();
    expect(getEvents).toHaveBeenCalledWith({ startLedger: SEQ, endLedger: SEQ + 1, filters: [], limit: 3 });
  });

  it("does not trust a short page: it continues until an event past the ledger", async () => {
    const getEvents = vi.fn()
      .mockResolvedValueOnce(page([ev("a", "t1"), ev("b", "t2")], "c1"))
      .mockResolvedValueOnce(page([ev("z", "t9", SEQ + 1)], "c2"));
    const events = await fetchLedgerEvents(getEvents, SEQ, 3);
    expect(events.map((e) => e.id)).toEqual(["a", "b"]);
    expect(getEvents).toHaveBeenNthCalledWith(2, { cursor: "c1", filters: [], limit: 3 });
  });

  it("collects every event from a provider that returns fewer than the limit", async () => {
    // The provider clamps pages to 2 events although 10 were requested.
    const getEvents = vi.fn()
      .mockResolvedValueOnce(page([ev("a", "t1"), ev("b", "t1")], "c1"))
      .mockResolvedValueOnce(page([ev("c", "t2"), ev("d", "t3")], "c2"))
      .mockResolvedValueOnce(page([ev("e", "t3"), ev("z", "t9", SEQ + 1)], "c3"));
    const events = await fetchLedgerEvents(getEvents, SEQ, 10);
    expect(events.map((e) => e.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(getEvents).toHaveBeenCalledTimes(3);
  });

  it("stops on an empty page at the chain tip", async () => {
    const getEvents = vi.fn()
      .mockResolvedValueOnce(page([ev("a", "t1"), ev("b", "t1")], "c1"))
      .mockResolvedValueOnce(page([], "c2"));
    await expect(fetchLedgerEvents(getEvents, SEQ, 2)).resolves.toHaveLength(2);
    expect(getEvents).toHaveBeenCalledTimes(2);
  });
});

describe("Lucent ledger fetch: wrapping", () => {
  it("groups events into transactions and operations in RPC order", () => {
    const ledger = { sequence: SEQ, hash: "h", prev_hash: "p", closed_at: "2026-11-26T00:00:00Z" };
    const events = [ev("a", "t2"), ev("b", "t2"), ev("c", "t1", SEQ, 0), ev("d", "t1", SEQ, 1)];
    const [block, transactions, operations, effects, all] = wrapLedger(ledger, events);
    expect(transactions.map((tx) => tx.hash)).toEqual(["t2", "t1"]);
    expect(transactions.map((tx) => tx.operations.map((op) => op.operation_index))).toEqual([[0], [0, 1]]);
    expect(operations).toHaveLength(3);
    expect(effects).toEqual([]);
    expect(block).toMatchObject({ sequence: SEQ, hash: "h", closed_at: ledger.closed_at });
    expect(block.events).toBe(all);
    const { seen } = walkLikeIndexer({ block, transactions });
    expect(seen.map((e) => e.id)).toEqual(["a", "b", "c", "d"]);
    for (const event of seen) {
      expect(event.ledger).toMatchObject({ sequence: SEQ, closed_at: ledger.closed_at });
      expect(event.transaction.hash).toBe(event.txHash);
      expect(event.contractId).toBe("CLUCENT");
    }
    expect(() => JSON.stringify(block)).not.toThrow();
  });

  it("claims nothing it does not know: no success flag, operation type unknown", () => {
    const [, transactions, operations] = wrapLedger({ sequence: SEQ }, [ev("a", "t1")]);
    for (const tx of transactions) {
      expect(tx).not.toHaveProperty("successful");
      expect(tx).not.toHaveProperty("ref");
    }
    for (const op of operations) {
      expect(op.type).toBe("unknown");
      expect(op).not.toHaveProperty("transaction_successful");
      expect(op).not.toHaveProperty("ref");
    }
  });
});

describe("Lucent ledger fetch: install", () => {
  const ledger = { sequence: SEQ, hash: "h", prev_hash: "p", closed_at: "2026-11-26T00:00:00Z" };
  function setup(env = noProject) {
    class StellarApi { async fetchAndWrapLedger() { return "stock"; } }
    const rpcGetEvents = vi.fn()
      .mockResolvedValueOnce(page([ev("a", "t1")], "c1"))
      .mockResolvedValueOnce(page([ev("z", "t9", SEQ + 1)], "c2"));
    class RpcServer { getEvents(request) { return rpcGetEvents(this, request); } }
    const soroban = Object.assign(Object.create(RpcServer.prototype), {
      getEvents: () => { throw new Error("cached SorobanServer.getEvents used"); },
    });
    const call = vi.fn().mockResolvedValue(ledger);
    const ledgers = { ledger: vi.fn(() => ({ call })) };
    const logger = { info: vi.fn() };
    install(StellarApi, { StellarBlockWrapped: FakeBlockWrapped, formatBlockUtil, RpcServer, logger }, env);
    const api = Object.assign(new StellarApi(), { api: { ledgers: () => ledgers }, sorobanClient: soroban });
    return { StellarApi, api, ledgers, rpcGetEvents, soroban, logger };
  }

  it("replaces fetchAndWrapLedger with a header fetch plus RPC events", async () => {
    const { api, ledgers, rpcGetEvents, soroban, logger } = setup();
    const result = await api.fetchAndWrapLedger(SEQ);
    expect(ledgers.ledger).toHaveBeenCalledWith(SEQ);
    expect(rpcGetEvents).toHaveBeenNthCalledWith(1, soroban,
      { startLedger: SEQ, endLedger: SEQ + 1, filters: [], limit: MAX_EVENTS_LIMIT });
    expect(result.getHeader()).toEqual({ height: SEQ });
    expect(walkLikeIndexer(result.block).seen.map((e) => e.id)).toEqual(["a"]);
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it("keeps the stock fetch reachable for the comparison harness", async () => {
    const { api } = setup();
    await expect(api.fetchAndWrapLedgerStock(SEQ)).resolves.toBe("stock");
  });

  it("refuses a project with handler kinds the wrappers cannot serve", () => {
    const dir = mkdtempSync(join(tmpdir(), "lucent-project-"));
    const manifest = join(dir, "project.yaml");
    writeFileSync(manifest, "dataSources:\n  - kind: stellar/Runtime\n    mapping:\n      handlers:\n        - handler: h\n          kind: stellar/OperationHandler\n");
    expect(() => setup({ LUCENT_PROJECT_MANIFEST: manifest })).toThrow(/cannot serve stellar\/OperationHandler/);
    expect(() => assertSupportedProject("  - kind: stellar/Runtime\n          kind: soroban/EventHandler\n")).not.toThrow();
  });

  it("serves every handler and datasource kind the Lucent project declares", () => {
    const kinds = [...project.dataSources, ...(project.templates ?? [])].flatMap((ds) =>
      [ds.kind, ...ds.mapping.handlers.map((handler) => handler.kind)]);
    expect(kinds.length).toBeGreaterThan(0);
    for (const kind of new Set(kinds)) expect(HANDLER_KINDS.has(kind)).toBe(true);
  });
});
