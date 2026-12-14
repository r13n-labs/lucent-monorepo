import { Address, scValToNative, xdr } from "@stellar/stellar-base";
import { rpcRequest } from "./rpc";
export const instanceKey = (contract: string): xdr.LedgerKey => key(contract, xdr.ScVal.scvLedgerKeyContractInstance());
export function key(contract: string, value: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: Address.fromString(contract).toScAddress(),
    key: value, durability: xdr.ContractDataDurability.persistent() }));
}
export function enumKey(contract: string, name: string, arg: xdr.ScVal): xdr.LedgerKey {
  return key(contract, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), arg]));
}
export async function readEntries(keys: xdr.LedgerKey[], timeoutMs = 8000): Promise<{ ledger: number; values: Map<string, any> }> {
  if (keys.length > 200) throw new Error("getLedgerEntries maximum is 200 keys");
  const result = await rpcRequest("getLedgerEntries", { keys: keys.map(k => k.toXDR("base64")) }, timeoutMs);
  if (!Number.isInteger(result?.latestLedger) || !Array.isArray(result.entries)) throw new Error("Malformed ledger entries response");
  const values = new Map<string, any>();
  for (const entry of result.entries) {
    const value = xdr.LedgerEntryData.fromXDR(entry.xdr, "base64").contractData().val();
    if (value.switch().name === "scvContractInstance") {
      const data: Record<string, unknown> = {};
      for (const item of value.instance().storage() ?? []) {
        const k = scValToNative(item.key()), decoded = scValToNative(item.val());
        // Preserve parameterized instance keys (e.g. registry Branch(token));
        // collapsing to the variant name would retain only the final branch.
        data[JSON.stringify(k)] = decoded;
        if (!Array.isArray(k) || k.length === 1) data[String(Array.isArray(k) ? k[0] : k)] = decoded;
      }
      values.set(entry.key, data);
    } else values.set(entry.key, scValToNative(value));
  }
  return { ledger: result.latestLedger, values };
}
export const entryValue = (values: Map<string, any>, k: xdr.LedgerKey): any => values.get(k.toXDR("base64"));
export function checkedU32(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 0xffff_ffff) throw new Error(`Invalid u32: ${String(value)}`);
  return n;
}
