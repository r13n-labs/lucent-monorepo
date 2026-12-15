import { Client, Err } from "@stellar/stellar-sdk/contract";
import type { ClientOptions } from "@stellar/stellar-sdk/contract";

import type { SanitizedDeployment } from "@/config/types.ts";

import { browserRpcUrl } from "./network.ts";
import { signAuthEntry, signTransactionXdr } from "./wallet.ts";

export type ContractClient = Client & Record<string, (...args: never[]) => Promise<unknown>>;

export async function contractClient(
  config: SanitizedDeployment,
  contractId: string,
  publicKey?: string,
): Promise<ContractClient> {
  const options: ClientOptions = {
    contractId,
    rpcUrl: browserRpcUrl(config),
    networkPassphrase: config.network.passphrase,
    allowHttp: true,
    publicKey,
    signTransaction: publicKey
      ? async (xdr, opts) =>
          signTransactionXdr(xdr, {
            networkPassphrase: opts?.networkPassphrase ?? config.network.passphrase,
            address: opts?.address ?? publicKey,
          })
      : undefined,
    signAuthEntry: publicKey
      ? async (entry, opts) =>
          signAuthEntry(entry, {
            networkPassphrase: opts?.networkPassphrase ?? config.network.passphrase,
            address: opts?.address ?? publicKey,
          })
      : undefined,
  };
  return (await Client.from(options)) as ContractClient;
}

/**
 * A read-only simulation reverted. `hostError` keeps the RPC host log because
 * the SDK maps the code through the called contract's error enum, which is
 * wrong when the revert came from a nested call such as the price feed.
 */
export class ContractViewError extends Error {
  readonly contractId: string;
  readonly method: string;
  readonly hostError: string;

  constructor(contractId: string, method: string, hostError: string) {
    const code = hostError.match(/Error\(Contract,\s*#\d+\)/)?.[0];
    super(code ? `${method} reverted with ${code}` : `${method} reverted`);
    this.name = "ContractViewError";
    this.contractId = contractId;
    this.method = method;
    this.hostError = hostError;
  }
}

// Read-only clients are reused: building one downloads the contract spec (~1s).
const readClients = new Map<string, Promise<ContractClient>>();

export async function viewMethod<T>(
  config: SanitizedDeployment,
  contractId: string,
  method: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const key = `${config.network.rpc_url}:${contractId}`;
  if (!readClients.has(key)) {
    readClients.set(key, contractClient(config, contractId).catch((error: unknown) => {
      readClients.delete(key);
      throw error;
    }));
  }
  const client = await readClients.get(key)!;
  const fn = client[method] as
    | ((args?: Record<string, unknown>) => Promise<{
        result: T;
        simulation?: { error?: string };
      }>)
    | undefined;
  if (typeof fn !== "function") {
    throw new Error(`Contract ${contractId} has no method ${method}`);
  }
  const assembled = Object.keys(args).length > 0 ? await fn(args) : await fn();
  const result: unknown = assembled.result;
  if (result instanceof Err) {
    throw new ContractViewError(contractId, method, assembled.simulation?.error ?? "");
  }
  return result as T;
}

export async function assembleMethod(
  config: SanitizedDeployment,
  contractId: string,
  publicKey: string,
  method: string,
  args: Record<string, unknown>,
): Promise<{ result: unknown; signAndSend: () => Promise<{ hash?: string; result?: unknown }> }> {
  const client = await contractClient(config, contractId, publicKey);
  const fn = client[method] as
    | ((args?: Record<string, unknown>) => Promise<{
        result: unknown;
        simulation?: { error?: string };
        signAndSend: () => Promise<{ hash?: string; result?: unknown; getTransactionResponse?: { txHash?: string; status?: string } }>;
      }>)
    | undefined;
  if (typeof fn !== "function") {
    throw new Error(`Contract ${contractId} has no method ${method}`);
  }
  const assembled = await fn(args);
  // A contract rejection comes back as a value, not a throw. Without this the
  // app would report "Simulation ready" and offer to sign a failing call.
  if (assembled.result instanceof Err) {
    throw new ContractViewError(contractId, method, assembled.simulation?.error ?? "");
  }
  return {
    result: assembled.result,
    signAndSend: async () => {
      const sent = await assembled.signAndSend();
      const response = sent.getTransactionResponse;
      if (response && response.status !== "SUCCESS") {
        throw new Error("The network did not confirm this transaction.");
      }
      const result = sent.result;
      if (result instanceof Err) throw new Error("The contract rejected this transaction.");
      return { hash: sent.hash ?? response?.txHash, result };
    },
  };
}
