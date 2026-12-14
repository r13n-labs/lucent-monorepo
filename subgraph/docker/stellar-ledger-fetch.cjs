"use strict";
/**
 * Replacement for StellarApi.fetchAndWrapLedger in @subql/node-stellar 6.2.0.
 * The Dockerfile copies this file next to the upstream module and installs it.
 *
 * The stock fetch pages through every transaction, operation and effect of a
 * ledger on Horizon and deep-clones them. On mainnet that is about 18 requests,
 * 5 seconds and over 1.5 GB per ledger, so the indexer cannot keep up with the
 * chain. Lucent's mappings read only Soroban event fields and the ledger
 * header, so this fetches just those: the Horizon ledger record and the
 * ledger's events from Soroban RPC.
 *
 * IndexerManager reaches event handlers through block.transactions[]
 * .operations[].events[], so each transaction that emitted events gets a
 * minimal transaction and one operation per operation index, in RPC
 * (application) order. Those wrappers carry only what this fetch knows: no
 * success flag, and the operation type is "unknown". Transaction, operation
 * and effect handlers would therefore see wrong data, so install() refuses to
 * start a project that declares any (see HANDLER_KINDS).
 *
 * Compared with the stock fetch, event handlers receive the same events with
 * the same fields in the same order (docker/compare-ledger-fetch.cjs checks
 * this against live ledgers). The one addition is the native asset's fee
 * events for failed transactions, which stock drops because Horizon omits
 * failed transactions' operations. Lucent does not watch the native asset.
 */
const { existsSync, readFileSync } = require("node:fs");

// stellar-rpc's maximum page size.
const MAX_EVENTS_LIMIT = 10000;

// Handler and datasource kinds these wrappers can serve correctly.
const HANDLER_KINDS = new Set(["stellar/Runtime", "soroban/EventHandler", "stellar/BlockHandler"]);

function eventsLimit(env = process.env) {
  const raw = env.LUCENT_RPC_EVENTS_LIMIT;
  if (raw === undefined || raw === "") return MAX_EVENTS_LIMIT;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS_LIMIT) {
    throw new Error(`LUCENT_RPC_EVENTS_LIMIT must be an integer from 1 to ${MAX_EVENTS_LIMIT}`);
  }
  return limit;
}

/** Throws unless every `kind:` in the project manifest is one HANDLER_KINDS allows. */
function assertSupportedProject(manifestText) {
  const kinds = [...manifestText.matchAll(/^[\s-]*kind:\s*([\w/]+)\s*$/gm)].map((m) => m[1]);
  const unsupported = [...new Set(kinds.filter((kind) => !HANDLER_KINDS.has(kind)))];
  if (unsupported.length) {
    throw new Error(`Lucent ledger fetch cannot serve ${unsupported.join(", ")}: ` +
      "it builds transactions and operations from Soroban events only (subgraph/docker/stellar-ledger-fetch.cjs)");
  }
}

/**
 * All Soroban events of one ledger, in RPC order. stellar-rpc rejects a ledger
 * range together with a cursor, so only the first page is bounded; later pages
 * continue by cursor. The ledger is complete only on an empty page or the
 * first event past it: a short page proves nothing, because a provider may
 * return fewer events than the limit (upstream soroban.server.js warns of the
 * same thing).
 */
async function fetchLedgerEvents(getEvents, sequence, limit) {
  const events = [];
  let page = await getEvents({ startLedger: sequence, endLedger: sequence + 1, filters: [], limit });
  for (;;) {
    if (page.events.length === 0) return events;
    const inLedger = page.events.filter((event) => event.ledger === sequence);
    events.push(...inLedger);
    if (inLedger.length < page.events.length) return events;
    page = await getEvents({ cursor: page.cursor, filters: [], limit });
  }
}

/**
 * Builds the arguments for StellarBlockWrapped. Back references point at
 * separate objects with empty lists, as upstream's clones do, so the block has
 * no reference cycles.
 */
function wrapLedger(ledger, events) {
  const header = { ...ledger, transactions: [], operations: [], effects: [], events: [] };
  const transactions = [];
  const operations = [];
  const txByHash = new Map();
  const opByKey = new Map();
  for (const event of events) {
    let tx = txByHash.get(event.txHash);
    if (!tx) {
      const fields = { id: event.txHash, hash: event.txHash, ledger_attr: ledger.sequence };
      tx = { ...fields, ledger: header, operations: [], effects: [], events: [] };
      tx.ref = { ...fields, ledger: header, operations: [], effects: [], events: [] };
      txByHash.set(event.txHash, tx);
      transactions.push(tx);
    }
    const operationIndex = event.operationIndex ?? 0;
    const opKey = `${event.txHash}:${operationIndex}`;
    let op = opByKey.get(opKey);
    if (!op) {
      const fields = { type: "unknown", transaction_hash: event.txHash, operation_index: operationIndex };
      op = { ...fields, ledger: header, transaction: tx.ref, effects: [], events: [] };
      op.ref = { ...fields, ledger: header, transaction: tx.ref, effects: [], events: [] };
      opByKey.set(opKey, op);
      tx.operations.push(op);
      operations.push(op);
    }
    event.ledger = header;
    event.transaction = tx.ref;
    event.operation = op.ref;
    op.events.push(event);
    tx.events.push(event);
  }
  for (const item of [...transactions, ...operations]) delete item.ref;
  const block = { ...ledger, transactions, operations, effects: [], events };
  return [block, transactions, operations, [], events];
}

function upstreamDeps() {
  return {
    StellarBlockWrapped: require("./block.stellar").StellarBlockWrapped,
    formatBlockUtil: require("./utils.stellar").formatBlockUtil,
    // SorobanServer extends the SDK's rpc.Server. Calling the SDK method skips
    // SorobanServer's look-ahead event cache, which this fetch replaces.
    RpcServer: Object.getPrototypeOf(require("./soroban.server").SorobanServer),
    logger: require("@subql/node-core").getLogger("lucent-ledger-fetch"),
  };
}

function install(StellarApi, deps = upstreamDeps(), env = process.env) {
  const manifestPath = env.LUCENT_PROJECT_MANIFEST || "/app/project.yaml";
  if (existsSync(manifestPath)) assertSupportedProject(readFileSync(manifestPath, "utf8"));
  const { StellarBlockWrapped, formatBlockUtil, RpcServer, logger } = deps;
  const limit = eventsLimit(env);
  // Kept for docker/compare-ledger-fetch.cjs, which runs both in one process.
  StellarApi.prototype.fetchAndWrapLedgerStock ??= StellarApi.prototype.fetchAndWrapLedger;
  StellarApi.prototype.fetchAndWrapLedger = async function fetchAndWrapLedger(sequence) {
    const soroban = this.sorobanClient;
    const getEvents = (request) => RpcServer.prototype.getEvents.call(soroban, request);
    const [ledger, events] = await Promise.all([
      this.api.ledgers().ledger(sequence).call(),
      soroban ? fetchLedgerEvents(getEvents, sequence, limit) : Promise.resolve([]),
    ]);
    return formatBlockUtil(new StellarBlockWrapped(...wrapLedger(ledger, events)));
  };
  logger?.info(`Lucent ledger fetch installed: Horizon ledger header plus Soroban RPC events (page limit ${limit})`);
}

module.exports = { HANDLER_KINDS, MAX_EVENTS_LIMIT, assertSupportedProject, eventsLimit, fetchLedgerEvents, install, wrapLedger };
