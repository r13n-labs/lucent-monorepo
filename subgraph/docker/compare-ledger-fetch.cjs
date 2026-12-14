"use strict";
/**
 * Compares the stock and the Lucent ledger fetch on live ledgers, inside the
 * built image, through IndexerManager's real traversal:
 *
 *   docker run --rm --memory 3g --entrypoint node \
 *     -v "$PWD/docker/compare-ledger-fetch.cjs:/compare.cjs:ro" <image> /compare.cjs \
 *     --rpc https://mainnet.sorobanrpc.com --horizon https://horizon.stellar.org \
 *     [--limit 100] LEDGER...
 *
 * Passes when every event the stock fetch delivers is delivered unchanged and
 * in the same order, and every extra event is a native-asset fee event of a
 * failed transaction (stock drops those). --limit lowers the RPC page size to
 * exercise cursor paging on real data. The stock fetch needs up to 1.5 GB per
 * busy mainnet ledger, hence --memory.
 */
const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const rpcUrl = option("--rpc"), horizonUrl = option("--horizon"), limit = option("--limit");
const ledgers = args.map(Number);
if (!rpcUrl || !horizonUrl || !ledgers.length || ledgers.some((l) => !Number.isSafeInteger(l))) {
  console.error("usage: compare-ledger-fetch.cjs --rpc URL --horizon URL [--limit N] LEDGER...");
  process.exit(2);
}
if (limit) process.env.LUCENT_RPC_EVENTS_LIMIT = limit;

const { readFileSync } = require("node:fs");
const NODE = "/usr/local/lib/node_modules/@subql/node-stellar";
require(`${NODE}/node_modules/@subql/node-core/dist/logger.js`).initLogger(false, "json", "warn");
const { Asset, scValToNative } = require(`${NODE}/node_modules/@stellar/stellar-sdk`);
const { StellarApi } = require(`${NODE}/dist/stellar/api.stellar.js`);
const { SorobanServer } = require(`${NODE}/dist/stellar/soroban.server.js`);
const { StellarBlockWrapped } = require(`${NODE}/dist/stellar/block.stellar.js`);
const { IndexerManager } = require(`${NODE}/dist/indexer/indexer.manager.js`);

// The contracts the built project watches.
const watched = new Set([...readFileSync("/app/project.yaml", "utf8").matchAll(/contractId:\s*(C[A-Z2-7]{55})/g)].map((m) => m[1]));
const xdr = (v) => (v == null ? null : typeof v.toXDR === "function" ? v.toXDR("base64") : String(v));

async function reached(wrapped) {
  const events = [];
  const recorder = {
    indexBlockContent: async () => {}, indexOperation: async () => {}, indexEffect: async () => {},
    indexTransaction: async () => {}, indexEvent: async (e) => { events.push(e); },
  };
  await IndexerManager.prototype.indexBlockData.call(recorder, wrapped.block, [], () => undefined);
  return events.map((e) => {
    const contractId = e.contractId?.toString();
    return {
      id: e.id, contractId, txHash: e.txHash, type: e.type, operationIndex: e.operationIndex,
      ledger: e.ledger?.sequence, closedAt: e.ledger?.closed_at, ledgerClosedAt: e.ledgerClosedAt,
      txRef: e.transaction?.hash, topic: e.topic.map(xdr), value: xdr(e.value),
      passesFilter: StellarBlockWrapped.filterEventProcessor(e, { contractId }, contractId),
      feeTopic: e.topic.length ? scValToNative(e.topic[0]) === "fee" : false,
    };
  });
}

(async () => {
  const passphrase = (await (await fetch(horizonUrl)).json()).network_passphrase;
  const nativeSac = Asset.native().contractId(passphrase);
  const api = new StellarApi(horizonUrl, new SorobanServer(rpcUrl, { allowHttp: rpcUrl.startsWith("http:") }), {});
  let ok = true;
  for (const sequence of ledgers) {
    const stock = await reached(await api.fetchAndWrapLedgerStock(sequence));
    const patched = await reached(await api.fetchAndWrapLedger(sequence));
    const view = (e) => JSON.stringify({ ...e, feeTopic: undefined });
    const patchedById = new Map(patched.map((e) => [e.id, e]));
    const missing = stock.filter((e) => !patchedById.has(e.id));
    const changed = stock.filter((e) => patchedById.has(e.id) && view(patchedById.get(e.id)) !== view(e));
    const stockIds = new Set(stock.map((e) => e.id));
    const order = patched.filter((e) => stockIds.has(e.id)).map((e) => e.id).join() === stock.map((e) => e.id).join();
    const extras = patched.filter((e) => !stockIds.has(e.id));
    let unexplained = 0;
    for (const e of extras) {
      const tx = await (await fetch(`${horizonUrl.replace(/\/$/, "")}/transactions/${e.txHash}`)).json();
      if (!(e.contractId === nativeSac && e.feeTopic && tx.successful === false)) unexplained++;
    }
    const lucent = (list) => list.filter((e) => watched.has(e.contractId)).length;
    const pass = !missing.length && !changed.length && order && !unexplained;
    ok &&= pass;
    console.log(`ledger ${sequence}: stock=${stock.length} patched=${patched.length} lucent stock=${lucent(stock)} patched=${lucent(patched)} ` +
      `missing=${missing.length} changed=${changed.length} order=${order} extras=${extras.length} unexplained=${unexplained} => ${pass ? "OK" : "MISMATCH"}`);
  }
  console.log(ok ? "PASS" : "FAIL");
  process.exit(ok ? 0 : 1);
})().catch((error) => { console.error("FAIL:", error); process.exit(1); });
