#!/usr/bin/env node
// Read-only capture of mainnet provider state; signed imports are loopback-only.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const publicRpc = 'https://mainnet.sorobanrpc.com';
const localPassphrase = 'Standalone Network ; February 2017';
const profile = JSON.parse(readFileSync(join(root, 'config/branches/mainnet-xlm-reflector-redstone.json')));
const [command, directory] = process.argv.slice(2);
if (!directory) throw new Error('usage: oracle-state.mjs settings|import|verify-settings|verify-import DIRECTORY');
const dir = resolve(directory);
mkdirSync(dir, { recursive: true });
const save = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + '\n');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Reject unsafe import destinations before loading signing support. The offline
// endpoint tests consequently require no installed SDK or network connection.
if (['import', 'verify-import', 'verify-settings'].includes(command)) localUrl();
const require = createRequire(new URL('../../../frontend/package.json', import.meta.url));
const { Account, Address, Contract, Keypair, Networks, Operation, TransactionBuilder,
  nativeToScVal, scValToNative, rpc, xdr } = require('@stellar/stellar-sdk');
async function call(url, method, params = {}) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}
// Numeric LedgerKeys use the pinned protocol-29 ConfigSettingID schema. The
// CLI 27 settings command omits newer settings and must not define this capture.
const settingsKeys = Array.from({ length: 21 }, (_, id) => {
  const bytes = Buffer.alloc(8); bytes.writeUInt32BE(8); bytes.writeUInt32BE(id, 4);
  return bytes.toString('base64');
});
const mutableSettings = ['contract_max_size_bytes', 'contract_compute_v0', 'contract_ledger_cost_v0',
  'contract_historical_data_v0', 'contract_events_v0', 'contract_bandwidth_v0',
  'contract_cost_params_cpu_instructions', 'contract_cost_params_memory_bytes',
  'contract_data_key_size_bytes', 'contract_data_entry_size_bytes', 'state_archival',
  'contract_execution_lanes', 'contract_parallel_compute_v0', 'contract_ledger_cost_ext_v0', 'scp_timing'];
async function settings(url) {
  const network = await call(url, 'getNetwork');
  if (network.protocolVersion !== 29) throw new Error('This rehearsal is pinned to protocol 29; review a changed protocol first');
  const result = await call(url, 'getLedgerEntries', { keys: settingsKeys, xdrFormat: 'json' });
  const kind = entry => Object.keys(entry.dataJson.config_setting)[0];
  const selected = result.entries.filter(e => mutableSettings.includes(kind(e)));
  if (selected.length !== mutableSettings.length || new Set(selected.map(kind)).size !== mutableSettings.length) throw new Error('Incomplete mainnet resource configuration');
  selected.sort((a, b) => mutableSettings.indexOf(kind(a)) - mutableSettings.indexOf(kind(b)));
  return { network, ledger: result.latestLedger, all: result.entries,
    upgrade: { updated_entry: selected.map(e => e.dataJson.config_setting) } };
}
function localUrl() {
  const value = process.env.LUCENT_RPC_URL;
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || !url.port || url.username || url.password)
    throw new Error('Provider imports require an explicit loopback HTTP endpoint');
  if (!process.env.XDG_CONFIG_HOME || !resolve(process.env.XDG_CONFIG_HOME).startsWith(dir + '/'))
    throw new Error('Imports require isolated disposable CLI identities');
  return value;
}
function mapVal(value, remap) {
  switch (value.switch().name) {
    case 'scvAddress': {
      const address = Address.fromScVal(value).toString();
      return remap.has(address) ? Address.fromString(remap.get(address)).toScVal() : value;
    }
    case 'scvVec': return xdr.ScVal.scvVec(value.vec()?.map(v => mapVal(v, remap)) ?? null);
    case 'scvMap': return xdr.ScVal.scvMap(value.map()?.map(e => new xdr.ScMapEntry({
      key: mapVal(e.key(), remap), val: mapVal(e.val(), remap) })) ?? null);
    default: return value;
  }
}
// Address relocation can change host map order. Compare recursively by key,
// retaining ScVal types and exact scalar bytes rather than coercing to JS values.
function canonical(value) {
  if (value.switch().name === 'scvMap') return ['map', value.map()?.map(e => [canonical(e.key()), canonical(e.val())])
    .sort((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0]))) ?? null];
  if (value.switch().name === 'scvVec') return ['vec', value.vec()?.map(canonical) ?? null];
  return value.toXDR('base64');
}
async function verifyImportedStorage(url, capture, providers, remap) {
  const expected = capture.entries.map(e => xdr.LedgerEntryData.fromXDR(e.xdr, 'base64'))
    .filter(e => e.switch().name === 'contractData' && providers.some(p => p.original === Address.fromScAddress(e.contractData().contract()).toString()))
    .map(e => e.contractData());
  const keys = expected.map(e => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(remap.get(Address.fromScAddress(e.contract()).toString())).toScAddress(),
    key: mapVal(e.key(), remap), durability: e.durability() })).toXDR('base64'));
  const fetched = await call(url, 'getLedgerEntries', { keys });
  if (fetched.entries.length !== expected.length) throw new Error('Missing imported storage');
  const byKey = new Map(fetched.entries.map(e => [e.key, xdr.LedgerEntryData.fromXDR(e.xdr, 'base64').contractData().val()]));
  for (const [i, entry] of expected.entries()) {
    let original = entry.val(), actual = byKey.get(keys[i]);
    if (!actual) throw new Error('Missing imported storage key');
    if (entry.key().switch().name === 'scvLedgerKeyContractInstance') {
      const provider = providers.find(p => p.original === Address.fromScAddress(entry.contract()).toString());
      if (actual.instance().executable().wasmHash().toString('hex') !== provider.imported_wasm_sha256)
        throw new Error('Imported instance executable mismatch');
      original = xdr.ScVal.scvMap(original.instance().storage() ?? []);
      actual = xdr.ScVal.scvMap(actual.instance().storage() ?? []);
    }
    if (JSON.stringify(canonical(mapVal(original, remap))) !== JSON.stringify(canonical(actual)))
      throw new Error('Imported storage differs beyond declared address remapping');
  }
  save('oracle-storage-verified.json', { local_ledger: fetched.latestLedger, verified_entries: expected.length });
}
if (command === 'settings') {
  const capture = await settings(publicRpc);
  if (capture.network.passphrase !== Networks.PUBLIC) throw new Error('Wrong upstream network');
  save('mainnet-settings-capture.json', capture);
  save('mainnet-settings.json', capture.upgrade);
  console.log(`Captured protocol 29 resource settings at mainnet ledger ${capture.ledger}`);
} else if (command === 'verify-settings') {
  const capture = await settings(localUrl());
  if (capture.network.passphrase !== localPassphrase) throw new Error('Wrong local network');
  const expected = JSON.parse(readFileSync(join(dir, 'mainnet-settings.json')));
  if (JSON.stringify(capture.upgrade) !== JSON.stringify(expected)) throw new Error('Local resource settings differ from captured mainnet settings');
  save('local-settings-verified.json', capture);
  console.log('Verified every upgradeable resource setting against mainnet capture');
} else if (command === 'verify-import') {
  const proof = JSON.parse(readFileSync(join(dir, 'oracle-import-progress.json')));
  await verifyImportedStorage(localUrl(), JSON.parse(readFileSync(join(dir, 'oracle-source-capture.json'))),
    proof.providers, new Map(Object.entries(proof.remapping)));
} else if (command === 'import') {
  const url = localUrl();
  const network = await call(url, 'getNetwork');
  if (network.passphrase !== localPassphrase || network.protocolVersion !== 29) throw new Error('Wrong import network');
  const sdk = new rpc.Server(url, { allowHttp: true });
  const upstream = new rpc.Server(publicRpc);
  const signer = Keypair.fromSecret(execFileSync('stellar', ['keys', 'secret', process.env.LUCENT_ADMIN_SOURCE], { encoding: 'utf8' }).trim());
  if (signer.publicKey() !== process.env.LUCENT_ADMIN_ADDRESS) throw new Error('Disposable signer mismatch');
  const cliArgs = ['--rpc-url', url, '--network-passphrase', localPassphrase];
  const native = execFileSync('stellar', ['contract', 'id', 'asset', ...cliArgs, '--asset', 'native'], { encoding: 'utf8' }).trim().replaceAll('"', '');
  // Instantiate native XLM before the imported RedStone adapter validates it.
  execFileSync('stellar', ['contract', 'asset', 'deploy', ...cliArgs, '--source-account', process.env.LUCENT_ADMIN_SOURCE, '--asset', 'native'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const upstreamNative = profile.price_feed.secondary.query_asset.Stellar;
  const asset = source => source.query_asset.Other
    ? xdr.ScVal.scvVec([nativeToScVal('Other', { type: 'symbol' }), nativeToScVal(source.query_asset.Other, { type: 'symbol' })])
    : xdr.ScVal.scvVec([nativeToScVal('Stellar', { type: 'symbol' }), Address.fromString(source.query_asset.Stellar).toScVal()]);
  const sources = [profile.price_feed.primary, profile.price_feed.secondary];
  const reads = [];
  const keys = new Map();
  for (const source of sources) {
    for (const method of ['base', 'assets', 'decimals', 'resolution', 'lastprice']) {
      const args = method === 'lastprice' ? [asset(source)] : [];
      const tx = new TransactionBuilder(new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0'),
        { fee: '100', networkPassphrase: Networks.PUBLIC }).addOperation(new Contract(source.oracle).call(method, ...args)).setTimeout(0).build();
      const simulation = await upstream.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(simulation)) throw new Error(`Upstream ${method}: ${JSON.stringify(simulation)}`);
      const footprint = simulation.transactionData.build().resources().footprint();
      for (const key of [...footprint.readOnly(), ...footprint.readWrite()]) keys.set(key.toXDR('base64'), key);
      reads.push({ contract: source.oracle, method, args: args.map(v => v.toXDR('base64')),
        result: simulation.result.retval.toXDR('base64'), ledger: simulation.latestLedger });
    }
  }
  const nativeKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: Address.fromString(upstreamNative).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent() }));
  keys.set(nativeKey.toXDR('base64'), nativeKey);
  const capture = await call(publicRpc, 'getLedgerEntries', { keys: [...keys.keys()] });
  if (capture.entries.length !== keys.size) throw new Error('Incomplete oracle footprint capture');
  const earliest = Math.min(...reads.map(r => r.ledger));
  if (capture.entries.some(e => e.lastModifiedLedgerSeq > earliest)) throw new Error('Oracle changed during capture; rerun for a consistent snapshot');
  save('oracle-source-capture.json', { rpc: publicRpc, ...capture, reads });
  const jsonCapture = await call(publicRpc, 'getLedgerEntries', { keys: [...keys.keys()], xdrFormat: 'json' });
  if (jsonCapture.entries.length !== keys.size || jsonCapture.entries.some(e => e.lastModifiedLedgerSeq > earliest))
    throw new Error('Oracle changed during JSON snapshot capture; retry');
  const ledger = (await call(publicRpc, 'getLedgers', { startLedger: jsonCapture.latestLedger, pagination: { limit: 1 }, xdrFormat: 'json' })).ledgers[0];
  const header = ledger.headerJson.header;
  const archival = JSON.parse(readFileSync(join(dir, 'mainnet-settings.json'))).updated_entry.find(e => e.state_archival).state_archival;
  save('provider-snapshot.json', { protocol_version: header.ledger_version, sequence_number: jsonCapture.latestLedger,
    timestamp: Number(ledger.ledgerCloseTime ?? ledger.closeTime), network_id: sha(Buffer.from(Networks.PUBLIC)), base_reserve: header.base_reserve,
    min_persistent_entry_ttl: archival.min_persistent_ttl, min_temp_entry_ttl: archival.min_temporary_ttl, max_entry_ttl: archival.max_entry_ttl,
    ledger_entries: jsonCapture.entries.map(e => ({ entry: { last_modified_ledger_seq: e.lastModifiedLedgerSeq, data: e.dataJson, ext: 'v0' }, live_until: e.liveUntilLedgerSeq })) });
  const entries = capture.entries.map(e => ({ ...e, decoded: xdr.LedgerEntryData.fromXDR(e.xdr, 'base64') }));
  const instances = entries.filter(e => e.decoded.switch().name === 'contractData' && e.decoded.contractData().key().switch().name === 'scvLedgerKeyContractInstance'
    && e.decoded.contractData().val().instance().executable().switch().name === 'contractExecutableWasm');
  const remap = new Map([[upstreamNative, native]]);
  const salts = new Map();
  for (const entry of instances) {
    const original = Address.fromScAddress(entry.decoded.contractData().contract()).toString();
    if (entry.decoded.contractData().val().instance().executable().switch().name !== 'contractExecutableWasm')
      throw new Error('Unexpected non-Wasm dependency in provider footprint');
    const salt = sha(Buffer.from(`lucent:oracle-state:${capture.latestLedger}:${original}`));
    const local = execFileSync('stellar', ['contract', 'id', 'wasm', ...cliArgs, '--source-account', signer.publicKey(), '--salt', salt], { encoding: 'utf8' }).trim().replaceAll('"', '');
    remap.set(original, local); salts.set(original, salt);
  }
  async function send(operation) {
    const tx = new TransactionBuilder(await sdk.getAccount(signer.publicKey()), { fee: '100', networkPassphrase: localPassphrase })
      .addOperation(operation).setTimeout(300).build();
    const simulation = await sdk.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(simulation)) throw new Error(`Import simulation failed: ${JSON.stringify(simulation)}`);
    const ready = rpc.assembleTransaction(tx, simulation).build(); ready.sign(signer);
    const submitted = await call(url, 'sendTransaction', { transaction: ready.toXDR() });
    if (!['PENDING', 'DUPLICATE'].includes(submitted.status)) throw new Error(`Import submission: ${JSON.stringify(submitted)}`);
    for (let i = 0; i < 60; i++) {
      const result = await call(url, 'getTransaction', { hash: submitted.hash });
      if (result.status === 'SUCCESS') return;
      if (result.status !== 'NOT_FOUND') throw new Error(`Import transaction: ${JSON.stringify(result)}`);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('Import confirmation timed out');
  }
  const helper = readFileSync(join(root, 'tools/oracle-state-import/target/wasm32v1-none/release/oracle_state_import.wasm'));
  await send(Operation.uploadContractWasm({ wasm: helper }));
  const hashes = new Map();
  for (const entry of entries.filter(e => e.decoded.switch().name === 'contractCode')) {
    const code = entry.decoded.contractCode(); const hash = code.hash().toString('hex');
    if (sha(code.code()) !== hash) throw new Error('Provider Wasm hash mismatch');
    writeFileSync(join(dir, `${hash}.wasm`), code.code());
    // Some providers embed their dependency's StrKey in a Wasm data segment.
    // Relocate only full fixed-width address literals; record every changed byte
    // range. Unmodified source bytes are separately tested at original addresses.
    const relocated = Buffer.from(code.code()); const relocations = [];
    for (const [from, to] of remap) {
      if (from.length !== 56 || to.length !== 56) throw new Error('Invalid address relocation');
      let offset = 0;
      while ((offset = code.code().indexOf(from, offset)) !== -1) {
        relocated.write(to, offset, 'ascii'); relocations.push({ offset, from, to }); offset += 56;
      }
    }
    const importedHash = sha(relocated);
    await send(Operation.uploadContractWasm({ wasm: relocated }));
    hashes.set(hash, { importedHash, relocations });
  }
  const proof = [];
  for (const entry of instances) {
    const data = entry.decoded.contractData(); const original = Address.fromScAddress(data.contract()).toString();
    const instance = data.val().instance(); const hash = instance.executable().wasmHash().toString('hex');
    if (!hashes.has(hash)) throw new Error('Missing provider dependency code');
    const { importedHash, relocations } = hashes.get(hash);
    const persistent = [], temporary = [];
    for (const other of entries.filter(e => e.decoded.switch().name === 'contractData')) {
      const item = other.decoded.contractData();
      if (Address.fromScAddress(item.contract()).toString() !== original || item.key().switch().name === 'scvLedgerKeyContractInstance') continue;
      (item.durability().name === 'persistent' ? persistent : temporary).push(xdr.ScVal.scvVec([item.key(), item.val()]));
    }
    const args = [Address.fromString(signer.publicKey()).toScVal(),
      xdr.ScVal.scvMap(instance.storage() ?? []), xdr.ScVal.scvVec(persistent), xdr.ScVal.scvVec(temporary),
      xdr.ScVal.scvVec([...remap].map(([from, to]) => xdr.ScVal.scvVec([Address.fromString(from).toScVal(), Address.fromString(to).toScVal()]))),
      xdr.ScVal.scvBytes(Buffer.from(importedHash, 'hex'))];
    await send(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeCreateContractV2(new xdr.CreateContractArgsV2({
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(signer.publicKey()).toScAddress(), salt: Buffer.from(salts.get(original), 'hex') })),
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(sha(helper), 'hex')), constructorArgs: args,
    })), auth: [] }));
    const local = remap.get(original);
    const fetched = await sdk.getContractWasmByContractId(local);
    if (sha(fetched) !== importedHash) throw new Error('Imported provider code differs from its recorded relocation');
    proof.push({ original, local, original_wasm_sha256: hash, imported_wasm_sha256: importedHash,
      address_relocations: relocations, persistent_entries: persistent.length, temporary_entries: temporary.length });
  }
  save('oracle-import-progress.json', { providers: proof, remapping: Object.fromEntries(remap) });
  await verifyImportedStorage(url, capture, proof, remap);
  for (const read of reads) {
    const args = read.args.map(v => mapVal(xdr.ScVal.fromXDR(v, 'base64'), remap));
    const tx = new TransactionBuilder(await sdk.getAccount(signer.publicKey()), { fee: '100', networkPassphrase: localPassphrase })
      .addOperation(new Contract(remap.get(read.contract)).call(read.method, ...args)).setTimeout(0).build();
    const actual = await sdk.simulateTransaction(tx);
    const expected = mapVal(xdr.ScVal.fromXDR(read.result, 'base64'), remap).toXDR('base64');
    if (!rpc.Api.isSimulationSuccess(actual) || actual.result.retval.toXDR('base64') !== expected)
      throw new Error(`Imported ${read.contract}.${read.method} differs from mainnet capture: ${actual.error ?? actual.result?.retval.toXDR('base64')} (expected ${expected})`);
  }
  const localProfile = structuredClone(profile);
  localProfile.network = 'local'; localProfile.name = 'mainnet-oracle-state-rehearsal';
  localProfile.price_feed.primary.oracle = remap.get(sources[0].oracle);
  localProfile.price_feed.secondary.oracle = remap.get(sources[1].oracle);
  localProfile.price_feed.secondary.query_asset.Stellar = native;
  save('profile.json', localProfile);
  const prices = reads.filter(r => r.method === 'lastprice').map((r, i) => {
    const quote = scValToNative(xdr.ScVal.fromXDR(r.result, 'base64'));
    return BigInt(quote.price) * 10n ** (14n - BigInt(sources[i].decimals));
  });
  const price = prices.reduce((a, b) => a < b ? a : b);
  if (price <= 0n) throw new Error('Nonpositive captured quote');
  // About $1,000 collateral at the lower captured quote; 7 token / 14 rate decimals.
  const collateral = (1000n * 10000000n * 100000000000000n + price - 1n) / price;
  save('oracle-import-proof.json', { ledger: capture.latestLedger, providers: proof, remapping: Object.fromEntries(remap),
    verified_methods: reads.length, conservative_price: price.toString(), bootstrap_collateral: collateral.toString(),
    differences: ['isolated network and remapped contract/native-asset addresses', 'embedded dependency address literals relocated in local Wasm; original Wasm retained for original-address snapshot checks',
      'fresh local storage TTLs', 'only provider read footprints copied; no publisher activity', 'local global-state size differs, so rent fees are not mainnet fee quotes'] });
  writeFileSync(join(dir, 'bootstrap-collateral.txt'), `${collateral}\n`);
  console.log(`Imported ${proof.length} provider Wasms with recorded address relocations; verified ${reads.length} metadata/quote calls against mainnet ledger ${capture.latestLedger}`);
} else throw new Error(`Unknown command ${command}`);
