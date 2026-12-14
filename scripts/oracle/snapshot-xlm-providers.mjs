#!/usr/bin/env node
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(new URL('../../frontend/package.json', import.meta.url));
const { Account, Address, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, xdr } = require('@stellar/stellar-sdk');
const url = 'https://mainnet.sorobanrpc.com';
const server = new rpc.Server(url);
const reflector = 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN';
const redstone = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
const native = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA';
async function call(method, params) {
  const response = await fetch(url, { method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({jsonrpc:'2.0', id:1, method, params}), signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}
const keys = new Map();
function add(key) { keys.set(key.toXDR('base64'), key); }
for (const [contract, asset] of [
  [reflector, xdr.ScVal.scvVec([nativeToScVal('Other', {type:'symbol'}), nativeToScVal('XLM', {type:'symbol'})])],
  [redstone, xdr.ScVal.scvVec([nativeToScVal('Stellar', {type:'symbol'}), Address.fromString(native).toScVal()])],
]) {
  for (const method of ['base', 'assets', 'decimals', 'resolution', 'lastprice']) {
  const tx = new TransactionBuilder(new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0'),
    {fee:'100', networkPassphrase:Networks.PUBLIC}).addOperation(new Contract(contract).call(method, ...(method === 'lastprice' ? [asset] : []))).setTimeout(0).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(JSON.stringify(sim));
  const footprint = sim.transactionData.build().resources().footprint();
  [...footprint.readOnly(), ...footprint.readWrite()].forEach(add);
  }
}
add(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract:Address.fromString(native).toScAddress(), key:xdr.ScVal.scvLedgerKeyContractInstance(),
  durability:xdr.ContractDataDurability.persistent(),
})));
const data = await call('getLedgerEntries', {keys:[...keys.keys()], xdrFormat:'json'});
if (data.entries.length !== keys.size) throw new Error('A footprint entry expired during snapshot capture; retry');
const ledgers = await call('getLedgers', {startLedger:data.latestLedger, pagination:{limit:1}, xdrFormat:'json'});
const header = ledgers.ledgers[0];
const ledgerHeader = header.headerJson.header;
const snapshot = {
  protocol_version:ledgerHeader.ledger_version, sequence_number:data.latestLedger,
  timestamp:Number(header.ledgerCloseTime ?? header.closeTime),
  network_id:'7ac33997544e3175d266bd022439b22cdb16508c01163f26e5cb2a3e1045a979',
  base_reserve:ledgerHeader.base_reserve, min_persistent_entry_ttl:2073600, min_temp_entry_ttl:17280, max_entry_ttl:3110400,
  ledger_entries:data.entries.map(e => ({entry:{last_modified_ledger_seq:e.lastModifiedLedgerSeq, data:e.dataJson, ext:'v0'}, live_until:e.liveUntilLedgerSeq})),
};
if (!Number.isSafeInteger(snapshot.timestamp)) throw new Error(`Missing ledger timestamp: ${JSON.stringify(header)}`);
const output = process.argv[2];
if (!output) throw new Error('Pass the output JSON path');
writeFileSync(output, JSON.stringify(snapshot, null, 2)+'\n', {flag:'wx'});
console.log(JSON.stringify({ledger:snapshot.sequence_number, timestamp:snapshot.timestamp, entries:data.entries.length, output}));
