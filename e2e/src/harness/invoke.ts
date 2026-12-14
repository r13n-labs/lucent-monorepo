import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
  type xdr as XdrNs,
} from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../network.js";
import {
  actionForMutationEvent,
  type MutationResult,
} from "./mutation-policy.js";

export type InvokeArg =
  | { type: "address"; value: string }
  | { type: "i128"; value: bigint | string }
  | { type: "u32"; value: number }
  | { type: "u64"; value: bigint | number | string }
  | { type: "bool"; value: boolean }
  | { type: "string"; value: string }
  | { type: "symbol"; value: string }
  | { type: "void" }
  | { type: "option"; value: InvokeArg | null }
  | { type: "vec"; value: InvokeArg[] }
  | { type: "map"; value: Array<{ key: InvokeArg; val: InvokeArg }> }
  | { type: "enum"; tag: string; values?: InvokeArg[] }
  | { type: "struct"; value: Record<string, InvokeArg> }
  | { type: "scval"; value: XdrNs.ScVal };

function toScVal(arg: InvokeArg): xdr.ScVal {
  switch (arg.type) {
    case "address":
      return nativeToScVal(arg.value, { type: "address" });
    case "i128":
      return nativeToScVal(BigInt(arg.value), { type: "i128" });
    case "u32":
      return nativeToScVal(arg.value, { type: "u32" });
    case "u64":
      return nativeToScVal(BigInt(arg.value), { type: "u64" });
    case "bool":
      return nativeToScVal(arg.value, { type: "bool" });
    case "string":
      return nativeToScVal(arg.value, { type: "string" });
    case "symbol":
      return nativeToScVal(arg.value, { type: "symbol" });
    case "void":
      return xdr.ScVal.scvVoid();
    case "option":
      if (arg.value === null) {
        return xdr.ScVal.scvVoid();
      }
      return toScVal(arg.value);
    case "vec":
      return xdr.ScVal.scvVec(arg.value.map(toScVal));
    case "map":
      return xdr.ScVal.scvMap(
        arg.value.map(
          ({ key, val }) =>
            new xdr.ScMapEntry({ key: toScVal(key), val: toScVal(val) }),
        ),
      );
    case "enum": {
      const values = (arg.values ?? []).map(toScVal);
      return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(arg.tag), ...values]);
    }
    case "struct": {
      const entries = Object.entries(arg.value).map(
        ([field, value]) =>
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol(field),
            val: toScVal(value),
          }),
      );
      entries.sort((a, b) => {
        const ka = a.key().sym().toString();
        const kb = b.key().sym().toString();
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      return xdr.ScVal.scvMap(entries);
    }
    case "scval":
      return arg.value;
    default: {
      const _exhaustive: never = arg;
      throw new Error(`unsupported arg: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export type InvokeOptions = {
  network: NetworkConfig;
  contractId: string;
  method: string;
  args?: InvokeArg[];
  source: Keypair;
  signers?: Keypair[];
  fee?: string;
  simulateOnly?: boolean;
  /** Leave these address credentials unsigned (targeted auth-negative tests). */
  omitAuthAddresses?: string[];
  /**
   * When true (default), refuse to submit if an address credential is still
   * unsigned after applying signers/omissions.
   */
  requireSignedAuth?: boolean;
  rpc?: TransactionRpc;
};

export type TransactionRpc = {
  getAccount(publicKey: string): Promise<Account>;
  simulateTransaction(
    tx: Parameters<rpc.Server["simulateTransaction"]>[0],
  ): Promise<rpc.Api.SimulateTransactionResponse>;
  sendTransaction(
    tx: Parameters<rpc.Server["sendTransaction"]>[0],
  ): Promise<rpc.Api.SendTransactionResponse>;
  getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse>;
};

export class MissingAuthorizationError extends Error {
  readonly name = "MissingAuthorizationError";
  constructor(readonly addresses: string[]) {
    super(`missing authorization for ${addresses.join(", ")}`);
  }
}

export class SimulationFailedError extends Error {
  readonly name = "SimulationFailedError";
  constructor(method: string, readonly diagnostics: string) {
    super(`simulate ${method} failed: ${diagnostics}`);
  }
}

function server(network: NetworkConfig): rpc.Server {
  return new rpc.Server(network.rpcUrl, { allowHttp: true });
}

function rpcFor(opts: InvokeOptions): TransactionRpc {
  return opts.rpc ?? server(opts.network);
}

async function loadAccount(
  srv: TransactionRpc,
  publicKey: string,
): Promise<Account> {
  return srv.getAccount(publicKey);
}

export function extractContractError(
  getTx: rpc.Api.GetFailedTransactionResponse,
): string {
  const dump = JSON.stringify(getTx);
  const match = dump.match(/Error\(Contract,\s*#(\d+)\)/);
  if (match) {
    return `contract error #${match[1]}`;
  }
  return "unknown contract failure";
}

export function authAddressesFromEntries(
  entries: xdr.SorobanAuthorizationEntry[] | undefined,
): string[] {
  const addresses: string[] = [];
  for (const entry of entries ?? []) {
    try {
      const creds = entry.credentials();
      if (creds.switch().name !== "sorobanCredentialsAddress") {
        continue;
      }
      const addr = Address.fromScAddress(creds.address().address()).toString();
      if (!addresses.includes(addr)) {
        addresses.push(addr);
      }
    } catch {
      // ignore malformed entries
    }
  }
  return addresses;
}

export function simulationSubmitDecision(
  sim: rpc.Api.SimulateTransactionResponse,
) {
  if (rpc.Api.isSimulationError(sim)) {
    return actionForMutationEvent({
      type: "simulation_error",
      error: sim.error,
    });
  }
  if (rpc.Api.isSimulationRestore(sim)) {
    return actionForMutationEvent({ type: "simulation_restore" });
  }
  return actionForMutationEvent({ type: "simulation_success" });
}

export async function submitOnceAndPoll(opts: {
  send: () => Promise<rpc.Api.SendTransactionResponse>;
  getTransaction: (hash: string) => Promise<rpc.Api.GetTransactionResponse>;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<{
  hash: string;
  getTx: rpc.Api.GetTransactionResponse;
  sendCount: number;
}> {
  const sent = await opts.send();
  const sendCount = 1;
  if (sent.status === "ERROR") {
    const action = actionForMutationEvent({
      type: "send_rejected",
      detail: JSON.stringify(sent.errorResult ?? sent),
    });
    throw new Error(
      `send rejected (${action.type === "return_failure" ? action.detail : sent.status})`,
    );
  }
  const hash = sent.hash;
  if (!hash) {
    throw new Error("send returned no transaction hash");
  }
  const poll = actionForMutationEvent({ type: "hash_returned", hash });
  if (poll.type !== "poll" || poll.hash !== hash) {
    throw new Error("mutation policy refused to poll the returned hash");
  }

  const timeoutMs = opts.pollTimeoutMs ?? 120_000;
  const intervalMs = opts.pollIntervalMs ?? 800;
  let getTx = await opts.getTransaction(hash);
  const deadline = Date.now() + timeoutMs;
  while (
    getTx.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, intervalMs));
    getTx = await opts.getTransaction(hash);
  }
  return { hash, getTx, sendCount };
}

export async function invokeContract<T = unknown>(
  opts: InvokeOptions,
): Promise<T> {
  const result = await submitMutation<T>(opts);
  if (result.status === "simulation_error") {
    throw new SimulationFailedError(
      opts.method,
      result.diagnostics ?? "simulation failed",
    );
  }
  if (result.status !== "success") {
    throw new Error(
      result.diagnostics ??
        `${opts.method} ${result.status}${result.hash ? ` hash=${result.hash}` : ""}`,
    );
  }
  return result.returnValue as T;
}

export async function submitMutation<T = unknown>(
  opts: InvokeOptions,
): Promise<MutationResult<T>> {
  const srv = rpcFor(opts);
  const account = await loadAccount(srv, opts.source.publicKey());
  const contract = new Contract(opts.contractId);
  const scArgs = (opts.args ?? []).map(toScVal);

  const baseTx = new TransactionBuilder(account, {
    fee: opts.fee ?? "100",
    networkPassphrase: opts.network.passphrase,
  })
    .addOperation(contract.call(opts.method, ...scArgs))
    .setTimeout(300)
    .build();

  const sim = await srv.simulateTransaction(baseTx);
  const decision = simulationSubmitDecision(sim);
  if (decision.type === "do_not_submit") {
    if (opts.simulateOnly && !rpc.Api.isSimulationError(sim) && !rpc.Api.isSimulationRestore(sim)) {
      // unreachable: simulateOnly success is handled below
    }
    return {
      status: "simulation_error",
      returnValue: null,
      diagnostics: decision.reason,
      authAddresses: [],
      sendCount: 0,
      contractError: decision.reason,
    };
  }

  if (opts.simulateOnly) {
    const success = sim as rpc.Api.SimulateTransactionSuccessResponse;
    const retval = success.result?.retval;
    return {
      status: "success",
      returnValue: (retval ? scValToNative(retval) : null) as T,
      authAddresses: authAddressesFromEntries(success.result?.auth),
      sendCount: 0,
    };
  }

  const success = sim as rpc.Api.SimulateTransactionSuccessResponse;
  const required = authAddressesFromEntries(success.result?.auth);
  const omit = new Set(opts.omitAuthAddresses ?? []);
  const signers = new Map<string, Keypair>();
  signers.set(opts.source.publicKey(), opts.source);
  for (const s of opts.signers ?? []) {
    signers.set(s.publicKey(), s);
  }

  const validUntil = success.latestLedger + 100;
  const unsigned: string[] = [];
  const auth = await Promise.all(
    (success.result?.auth ?? []).map(async (entry) => {
      try {
        const creds = entry.credentials();
        if (creds.switch().name !== "sorobanCredentialsAddress") {
          return entry;
        }
        const addr = Address.fromScAddress(creds.address().address()).toString();
        if (omit.has(addr)) {
          unsigned.push(addr);
          return entry;
        }
        const kp = signers.get(addr);
        if (!kp) {
          unsigned.push(addr);
          return entry;
        }
        return await authorizeEntry(
          entry,
          kp,
          validUntil,
          opts.network.passphrase,
        );
      } catch {
        return entry;
      }
    }),
  );

  if ((opts.requireSignedAuth ?? true) && unsigned.length > 0) {
    throw new MissingAuthorizationError(unsigned);
  }

  const simSigned: rpc.Api.SimulateTransactionSuccessResponse = {
    ...success,
    result: {
      ...success.result!,
      auth,
    },
  };

  const assembled = rpc.assembleTransaction(baseTx, simSigned).build();
  assembled.sign(opts.source);

  try {
    const { hash, getTx, sendCount } = await submitOnceAndPoll({
      send: () => srv.sendTransaction(assembled),
      getTransaction: (h) => srv.getTransaction(h),
    });
    if (getTx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      const meta = getTx.returnValue;
      return {
        hash,
        ledger: getTx.ledger,
        status: "success",
        returnValue: (meta ? scValToNative(meta) : null) as T,
        authAddresses: required,
        sendCount,
      };
    }
    const detail =
      getTx.status === rpc.Api.GetTransactionStatus.FAILED
        ? extractContractError(getTx as rpc.Api.GetFailedTransactionResponse)
        : String(getTx.status);
    const failedAction = actionForMutationEvent(
      getTx.status === rpc.Api.GetTransactionStatus.FAILED
        ? { type: "failed_on_chain", hash, detail }
        : { type: "ambiguous", hash, detail },
    );
    return {
      hash,
      status:
        getTx.status === rpc.Api.GetTransactionStatus.FAILED
          ? "failed"
          : "ambiguous",
      returnValue: null,
      contractError: detail,
      diagnostics: `${opts.method} ${failedAction.type} (${detail}) hash=${hash}`,
      authAddresses: required,
      sendCount,
    };
  } catch (err) {
    return {
      status: "send_error",
      returnValue: null,
      diagnostics: err instanceof Error ? err.message : String(err),
      authAddresses: required,
      sendCount: 1,
    };
  }
}

export async function viewContract<T = unknown>(
  network: NetworkConfig,
  contractId: string,
  method: string,
  args: InvokeArg[] = [],
  source: Keypair,
): Promise<T> {
  return invokeContract<T>({
    network,
    contractId,
    method,
    args,
    source,
    simulateOnly: true,
  });
}

export function addressArg(value: string): InvokeArg {
  return { type: "address", value };
}

export function i128Arg(value: bigint | string): InvokeArg {
  return { type: "i128", value };
}

export function u32Arg(value: number): InvokeArg {
  return { type: "u32", value };
}

export function u64Arg(value: bigint | number | string): InvokeArg {
  return { type: "u64", value };
}

export function boolArg(value: boolean): InvokeArg {
  return { type: "bool", value };
}

export function optionArg(value: InvokeArg | null): InvokeArg {
  return { type: "option", value };
}

export function structArg(value: Record<string, InvokeArg>): InvokeArg {
  return { type: "struct", value };
}

export async function changeTrustStarUsd(opts: {
  network: NetworkConfig;
  source: Keypair;
  assetCode: string;
  issuer: string;
}): Promise<void> {
  const srv = server(opts.network);
  const account = await loadAccount(srv, opts.source.publicKey());
  const asset = new Asset(opts.assetCode, opts.issuer);
  const tx = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: opts.network.passphrase,
  })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(180)
    .build();
  tx.sign(opts.source);
  const sent = await srv.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`changeTrust failed: ${JSON.stringify(sent)}`);
  }
  let getTx = await srv.getTransaction(sent.hash);
  const deadline = Date.now() + 60_000;
  while (
    getTx.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 500));
    getTx = await srv.getTransaction(sent.hash);
  }
  if (getTx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    const err = JSON.stringify(getTx);
    if (!/already|op_already/i.test(err)) {
      throw new Error(`changeTrust status=${getTx.status}`);
    }
  }
}

export function contractAddressFromKeypair(kp: Keypair): string {
  return Address.fromString(kp.publicKey()).toString();
}
