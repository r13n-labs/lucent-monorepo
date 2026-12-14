"use strict";
/**
 * Offline check of the Lucent ledger fetch against the real upstream modules in
 * the built image. CI runs it after building the image:
 *
 *   docker run --rm --entrypoint node \
 *     -v "$PWD/docker/ledger-fetch-contract.cjs:/check.cjs:ro" <image> /check.cjs
 *
 * The network is stubbed. Everything else is upstream code: the patched
 * StellarApi, StellarBlockWrapped, the block header helper, IndexerManager's
 * traversal and the event filter. It fails if the replacement and the node it
 * patches stop agreeing on shapes.
 */
const assert = require("node:assert/strict");

const NODE = "/usr/local/lib/node_modules/@subql/node-stellar";
require(`${NODE}/node_modules/@subql/node-core/dist/logger.js`).initLogger(false, "json", "warn");
const { StellarApi } = require(`${NODE}/dist/stellar/api.stellar.js`);
const { SorobanServer } = require(`${NODE}/dist/stellar/soroban.server.js`);
const { StellarBlockWrapped } = require(`${NODE}/dist/stellar/block.stellar.js`);
const { IndexerManager } = require(`${NODE}/dist/indexer/indexer.manager.js`);

const SEQ = 1000;
const LUCENT = "CBHYCGXGOVXCPOBPCRBVUHIWUCRQEBXW2E6QJNWW7D6JZBMEGY2OIHOC";
const OTHER = "CA3ZVHLKVA4BPNY3NJ7XGCRZN732FKBWDOU6U2NHMXP6P2I3K7V3CFJH";
const event = (id, txHash, contractId, operationIndex = 0, ledger = SEQ) => ({
  id, txHash, contractId: { toString: () => contractId }, operationIndex, ledger,
  type: "contract", topic: [], value: null, ledgerClosedAt: "2026-11-27T00:00:00Z",
});
const header = { sequence: SEQ, hash: "abc", prev_hash: "def", closed_at: "2026-11-27T00:00:00Z" };

(async () => {
  assert.equal(typeof StellarApi.prototype.fetchAndWrapLedgerStock, "function",
    "the image did not install the Lucent ledger fetch");

  // A provider that clamps pages to 2 events: the fetch must still collect all of them.
  const pages = [
    [event("1", "tx-a", OTHER), event("2", "tx-a", LUCENT)],
    [event("3", "tx-b", LUCENT, 0), event("4", "tx-b", LUCENT, 1)],
    [event("5", "tx-c", OTHER), event("9", "tx-z", OTHER, 0, SEQ + 1)],
  ];
  const requests = [];
  const RpcServer = Object.getPrototypeOf(SorobanServer);
  RpcServer.prototype.getEvents = async function (request) {
    requests.push(request);
    return { events: pages[requests.length - 1] ?? [], cursor: `c${requests.length}`, latestLedger: SEQ + 5 };
  };

  const api = new StellarApi("https://horizon.invalid", new SorobanServer("https://rpc.invalid"), {});
  api.stellarClient = { ledgers: () => ({ ledger: (sequence) => ({ call: async () => ({ ...header, sequence }) }) }) };
  const fetched = await api.fetchAndWrapLedger(SEQ);

  assert.deepEqual(requests[0], { startLedger: SEQ, endLedger: SEQ + 1, filters: [], limit: 10000 });
  assert.equal(requests.length, 3);
  assert.ok(fetched.block instanceof StellarBlockWrapped);
  assert.equal(fetched.getHeader().blockHeight, SEQ);
  assert.equal(fetched.block.block.closed_at, header.closed_at);

  // The real traversal, with a recording `this` in place of the Nest services.
  const reached = [];
  const recorder = {
    indexBlockContent: async () => {},
    indexTransaction: (tx, ds, vm) => IndexerManager.prototype.indexTransaction.call(
      { indexData: async () => {} }, tx, ds, vm),
    indexOperation: async () => {},
    indexEffect: async () => assert.fail("no effects are produced"),
    indexEvent: async (e) => { reached.push(e); },
  };
  await IndexerManager.prototype.indexBlockData.call(recorder, fetched.block, [{}], () => undefined);
  assert.deepEqual(reached.map((e) => e.id), ["1", "2", "3", "4", "5"]);

  // The event filter used for both static datasources and branch templates.
  const lucent = reached.filter((e) => StellarBlockWrapped.filterEventProcessor(e, { contractId: LUCENT }, undefined));
  assert.deepEqual(lucent.map((e) => e.id), ["2", "3", "4"]);
  const viaTemplate = reached.filter((e) => StellarBlockWrapped.filterEventProcessor(e, {}, LUCENT));
  assert.deepEqual(viaTemplate.map((e) => e.id), ["2", "3", "4"]);
  for (const e of reached) {
    assert.equal(e.ledger.sequence, SEQ);
    assert.equal(e.transaction.hash, e.txHash);
  }

  console.log("PASS: Lucent ledger fetch agrees with the upstream modules in this image");
})().catch((error) => {
  console.error("FAIL:", error);
  process.exit(1);
});
