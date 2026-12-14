import { Account, Address, BASE_FEE, Contract, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-base";
import { ADDRESSES } from "../config";
import { rpcRequest } from "./rpc";
export const u32 = (v: number): xdr.ScVal => nativeToScVal(v, { type: "u32" });
export const address = (v: string): xdr.ScVal => Address.fromString(v).toScVal();
export async function sampleView(contract: string, method: string, args: xdr.ScVal[] = [], timeoutMs = 8000): Promise<{ value: unknown; ledger: number }> {
  const tx = new TransactionBuilder(new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0"), {
    fee: BASE_FEE, networkPassphrase: ADDRESSES.passphrase,
  }).addOperation(new Contract(contract).call(method, ...args)).setTimeout(30).build();
  const r = await rpcRequest("simulateTransaction", { transaction: tx.toXDR() }, timeoutMs);
  if (r?.error || !r?.results?.[0]?.xdr || !Number.isInteger(r.latestLedger)) throw new Error(`${contract}.${method}: ${r?.error ?? "missing simulation result"}`);
  return { value: scValToNative(xdr.ScVal.fromXDR(r.results[0].xdr, "base64")), ledger: r.latestLedger };
}
