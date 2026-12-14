/** Read-only, bounded smoke test. No signatures, transactions or restoration. */
import { Account, Address, BASE_FEE, Contract, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-base";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const book = JSON.parse(readFileSync(process.env.LUCENT_ADDRESS_BOOK ?? resolve(here, "../src/config/generated/addresses.json"), "utf8"));
const rpcUrl = process.env.LUCENT_RPC_URL ?? book.rpcUrl;
const limit = Number(process.env.LUCENT_SAMPLE_SIZE ?? 32);
const startId = Number(process.env.LUCENT_SAMPLE_START_ID ?? 1);
if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(startId) || startId < 1 || startId > 0xffff_ffff) {
  throw new Error("Sample size must be 1..100 and start ID must be a positive u32");
}
const encode = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
async function request(method, params) {
  const response = await fetch(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
  const json = await response.json();
  if (!response.ok || json.error || !json.result) throw new Error(`${method}: ${encode(json.error ?? response.status)}`);
  return json.result;
}
async function view(contract, method, args = []) {
  const tx = new TransactionBuilder(new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0"), {
    fee: BASE_FEE, networkPassphrase: book.passphrase,
  }).addOperation(new Contract(contract).call(method, ...args)).setTimeout(30).build();
  const result = await request("simulateTransaction", { transaction: tx.toXDR() });
  if (result.error || !result.results?.[0]?.xdr) throw new Error(`${method}: ${String(result.error ?? "missing result").slice(0, 200)}`);
  return scValToNative(xdr.ScVal.fromXDR(result.results[0].xdr, "base64"));
}
let failures = 0;
async function check(label, task) {
  try { const value = await task(); console.log(`ok   ${label}: ${encode(value)}`); return value; }
  catch (error) { failures++; console.error(`FAIL ${label}: ${String(error).slice(0, 250)}`); return undefined; }
}
const c = book.contracts;
console.log(`Read-only ${book.network} smoke test (${new URL(rpcUrl).origin})`);
for (const [contract, methods] of [
  [c.branch_manager, ["total_debt", "total_collateral_ratio", "redemption_price", "risk_parameters"]],
  [c.active_pool, ["accounted_collateral", "aggregate_debt_state"]],
  [c.default_pool, ["accounted_collateral", "debt"]],
  [c.trove_manager, ["active_count"]],
  [c.stability_pool, ["total_deposits", "collateral_balance"]],
  [c.collateral_registry, ["base_rate"]],
]) for (const method of methods) await check(method, () => view(contract, method));

const upper = await check("allocated trove range", async () => {
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(c.trove_manager).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
  })).toXDR("base64");
  const result = await request("getLedgerEntries", { keys: [key] });
  const entry = result.entries?.find(e => e.key === key);
  if (!entry) throw new Error("TroveManager instance missing or archived");
  const values = xdr.LedgerEntryData.fromXDR(entry.xdr, "base64").contractData().val().instance().storage() ?? [];
  const next = values.find(item => encode(scValToNative(item.key())) === '["NextTroveId"]');
  const value = next && Number(scValToNative(next.val()));
  if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) throw new Error("Invalid NextTroveId");
  return value - 1;
});
if (upper !== undefined) {
  const end = Math.min(upper, startId + limit - 1);
  for (let id = startId; id <= end; id++) {
    const arg = nativeToScVal(id, { type: "u32" });
    const raw = await check(`trove ${id}`, () => view(c.trove_manager, "trove", [arg]));
    const status = Array.isArray(raw?.status) ? raw.status[0] : raw?.status;
    if (status === "Active" || status === "Zombie") {
      await check(`owner ${id}`, () => view(c.trove_nft, "owner_of", [arg]));
      await check(`latest trove ${id}`, () => view(c.trove_manager, "latest_trove", [arg]));
    }
  }
  console.log(`Sampled allocated IDs ${startId}..${end} of ${upper}; closed troves do not require live NFTs.`);
}
console.log(`${failures} failed reads. This bounded smoke test is not proof of full event coverage.`);
process.exitCode = failures ? 1 : 0;
