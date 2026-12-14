import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { Address, Keypair, SorobanDataBuilder, Transaction, xdr } from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";

import { readProtocol30GetLatestLedgerText } from "./protocol-fixture.js";

/**
 * A loopback Soroban JSON-RPC server for request-budget tests. It speaks the real wire format (so
 * the production `createRpcServer`, the SDK parsers and the generated contract clients run
 * unmodified) and counts every request by JSON-RPC method. Nothing leaves the machine.
 */

const GET_LATEST_LEDGER_FIXTURE_SEQUENCE = "65650059";
const FIXTURE_ACCOUNT_SEQUENCE = 123_456_789n;
const LIVE_UNTIL_AHEAD = 5_000_000;

export type SimulationHandler = (args: xdr.ScVal[]) => unknown;

/** A handler result meaning "the simulation fails", as the RPC reports a host error or a budget overrun. */
export class SimulationFailure {
  constructor(readonly message: string) {}
}

export type HttpFailure = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

export type RecordedRequest = {
  method: string;
  /** `getLedgerEntries` split by what it reads, because `getAccount` is a `getLedgerEntries`. */
  detail: string;
  responseBytes: number;
};

function defaultFor(spec: Spec, type: xdr.ScSpecTypeDef): unknown {
  switch (type.switch().name) {
    case "scSpecTypeBool":
      return false;
    case "scSpecTypeU32":
    case "scSpecTypeI32":
      return 1;
    case "scSpecTypeU64":
    case "scSpecTypeI64":
    case "scSpecTypeU128":
    case "scSpecTypeI128":
      return 1n;
    case "scSpecTypeAddress":
      return Keypair.random().publicKey();
    case "scSpecTypeOption":
      return undefined;
    case "scSpecTypeVec":
      return [];
    case "scSpecTypeResult":
      return defaultFor(spec, type.result().okType());
    case "scSpecTypeUdt": {
      const entry = spec.findEntry(type.udt().name().toString());
      if (entry.switch().name === "scSpecEntryUdtStructV0") {
        return Object.fromEntries(
          entry
            .udtStructV0()
            .fields()
            .map((field) => [field.name().toString(), defaultFor(spec, field.type())]),
        );
      }
      if (entry.switch().name === "scSpecEntryUdtUnionV0") {
        const first = entry.udtUnionV0().cases()[0];
        if (first?.switch().name !== "scSpecUdtUnionCaseVoidV0") {
          throw new Error("no default for a non-void union case");
        }
        return { tag: first.voidCase().name().toString(), values: undefined };
      }
      throw new Error(`no default for UDT ${type.udt().name().toString()}`);
    }
    default:
      throw new Error(`no default for ${type.switch().name}`);
  }
}

function merge(base: unknown, overrides: unknown): unknown {
  if (
    typeof base === "object" &&
    base !== null &&
    typeof overrides === "object" &&
    overrides !== null &&
    !Array.isArray(overrides)
  ) {
    const result: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(overrides)) result[key] = merge(result[key], value);
    return result;
  }
  return overrides;
}

/** A native value for a contract function's return type, with `overrides` merged over defaults. */
export function nativeFor(spec: Spec, functionName: string, overrides?: unknown): unknown {
  const output = spec.getFunc(functionName).outputs()[0];
  if (!output) throw new Error(`${functionName} has no output`);
  const type = output.switch().name === "scSpecTypeResult" ? output.result().okType() : output;
  return overrides === undefined
    ? defaultFor(spec, type)
    : typeof overrides === "object" && overrides !== null && !Array.isArray(overrides)
      ? merge(defaultFor(spec, type), overrides)
      : overrides;
}

function encodeReturn(spec: Spec, functionName: string, native: unknown): xdr.ScVal {
  const output = spec.getFunc(functionName).outputs()[0];
  if (!output) throw new Error(`${functionName} has no output`);
  const type = output.switch().name === "scSpecTypeResult" ? output.result().okType() : output;
  return spec.nativeToScVal(native, type);
}

/** A minimal Wasm module whose `contractspecv0` custom section holds `spec`. */
export function wasmWithSpec(entries: readonly xdr.ScSpecEntry[]): Buffer {
  const payload = Buffer.concat(entries.map((entry) => entry.toXDR()));
  const name = Buffer.from("contractspecv0");
  const leb = (value: number): Buffer => {
    const bytes: number[] = [];
    let rest = value;
    do {
      let byte = rest & 0x7f;
      rest >>>= 7;
      if (rest !== 0) byte |= 0x80;
      bytes.push(byte);
    } while (rest !== 0);
    return Buffer.from(bytes);
  };
  const body = Buffer.concat([leb(name.length), name, payload]);
  return Buffer.concat([
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    Buffer.from([0x00]),
    leb(body.length),
    body,
  ]);
}

/**
 * A provider plan: at most `perSecond` requests are accepted in any one second (measured with
 * `Date.now()`, so a test that fakes the clock fakes the plan's window too); the rest are answered
 * with HTTP 429, and a refused request does not count against the window. One plan may be shared
 * by several fake endpoints, as one provider key is shared by three keepers.
 */
export class ProviderPlan {
  /** Requests refused with 429 since the last `resetCounters()`. */
  limited = 0;
  /** `Date.now()` of every accepted request since the last `resetCounters()`. */
  accepted: number[] = [];
  #window: number[] = [];

  constructor(
    readonly perSecond: number,
    readonly retryAfterSeconds: number | null = 1,
  ) {}

  /** Whether a request arriving now is accepted; counts it either way. */
  admit(): boolean {
    const now = Date.now();
    this.#window = this.#window.filter((at) => at > now - 1_000);
    if (this.#window.length >= this.perSecond) {
      this.limited += 1;
      return false;
    }
    this.#window.push(now);
    this.accepted.push(now);
    return true;
  }

  resetCounters(): void {
    this.limited = 0;
    this.accepted = [];
  }

  /** The most requests accepted inside any window of one second since the last reset. */
  busiestSecond(): number {
    let busiest = 0;
    for (const start of this.accepted) {
      busiest = Math.max(
        busiest,
        this.accepted.filter((other) => other >= start && other < start + 1_000).length,
      );
    }
    return busiest;
  }
}

export class FakeSorobanRpc {
  readonly requests: RecordedRequest[] = [];
  ledger = 65_650_059;
  failure: HttpFailure | null = null;
  plan: ProviderPlan | null = null;
  /** Time every answer takes, in `setTimeout` time (so a faked clock models provider latency). */
  latencyMs = 0;
  readonly #handlers = new Map<string, SimulationHandler>();
  readonly #specs = new Map<string, Spec>();
  readonly #wasm = new Map<string, Buffer>();
  readonly #instances = new Map<string, { hash: string; storage: Array<[string, xdr.ScVal]> }>();
  readonly #latestLedgerText: string;
  #server: Server | null = null;
  #url = "";
  readonly #networkPassphrase: string;

  constructor(networkPassphrase: string) {
    this.#networkPassphrase = networkPassphrase;
    this.#latestLedgerText = readProtocol30GetLatestLedgerText();
  }

  get url(): string {
    return this.#url;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => void this.#handle(request, response));
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no TCP address");
    this.#url = `http://127.0.0.1:${address.port}/api-key-would-be-here`;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    this.#server = null;
  }

  advanceLedger(count = 1): void {
    this.ledger += count;
  }

  /** Contract function results: `native` is encoded with the contract's own spec. */
  setSpec(contractId: string, spec: Spec): void {
    this.#specs.set(contractId, spec);
  }

  /** A fixed result (a native value, or a raw `xdr.ScVal`) for one contract function. */
  setReturn(contractId: string, functionName: string, value: unknown): void {
    this.#handlers.set(`${contractId}:${functionName}`, () => value);
  }

  /** A result computed from the call arguments. */
  setHandler(contractId: string, functionName: string, handler: SimulationHandler): void {
    this.#handlers.set(`${contractId}:${functionName}`, handler);
  }

  setWasm(hash: string, wasm: Buffer): void {
    this.#wasm.set(hash, wasm);
  }

  /** A contract instance entry; `storage` entries are keyed by `Vec<Symbol>` as Lucent stores them. */
  setInstance(
    contractId: string,
    wasmHash: string | "stellar-asset",
    storage: Array<[string, xdr.ScVal]> = [],
  ): void {
    this.#instances.set(contractId, { hash: wasmHash, storage });
  }

  reset(): void {
    this.requests.length = 0;
    this.plan?.resetCounters();
  }

  /** Requests the plan refused with 429 since the last `reset()`. */
  get limited(): number {
    return this.plan?.limited ?? 0;
  }

  busiestSecond(): number {
    return this.plan?.busiestSecond() ?? 0;
  }

  /** Requests since the last `reset()`, by JSON-RPC method (and `getLedgerEntries` by target). */
  counts(detailed = false): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const request of this.requests) {
      const key = detailed ? request.detail : request.method;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }

  bytes(): Record<string, number> {
    const bytes: Record<string, number> = {};
    for (const request of this.requests) {
      bytes[request.method] = (bytes[request.method] ?? 0) + request.responseBytes;
    }
    return bytes;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      await this.#dispatch(request, response);
    } catch (error) {
      // A gap in the fake must fail the test loudly, not hang the client until its timeout.
      process.stderr.write(`fake RPC error: ${error instanceof Error ? error.message : error}\n`);
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("fake RPC error");
    }
  }

  async #dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body: { id: number; method: string; params?: Record<string, unknown> } = JSON.parse(
      Buffer.concat(chunks).toString("utf8"),
    );
    if (this.plan && !this.plan.admit()) {
      response.writeHead(429, {
        "content-type": "text/plain",
        ...(this.plan.retryAfterSeconds === null
          ? {}
          : { "retry-after": String(this.plan.retryAfterSeconds) }),
      });
      response.end("rate limit exceeded");
      return;
    }
    if (this.latencyMs > 0)
      await new Promise<void>((resolve) => setTimeout(resolve, this.latencyMs));
    if (this.failure) {
      this.requests.push({ method: body.method, detail: body.method, responseBytes: 0 });
      response.writeHead(this.failure.status, {
        "content-type": "text/plain",
        ...this.failure.headers,
      });
      response.end(this.failure.body ?? "");
      return;
    }
    let detail = body.method;
    let result: unknown;
    switch (body.method) {
      case "getHealth":
        result = {
          status: "healthy",
          latestLedger: this.ledger,
          oldestLedger: 1,
          ledgerRetentionWindow: 120_000,
        };
        break;
      case "getLatestLedger": {
        const text = this.#latestLedgerText.replace(
          `"sequence":${GET_LATEST_LEDGER_FIXTURE_SEQUENCE}`,
          `"sequence":${this.ledger}`,
        );
        this.#send(response, body.method, detail, text);
        return;
      }
      case "getLedgerEntries": {
        const rawKeys = body.params?.keys;
        const keys = Array.isArray(rawKeys) ? rawKeys.map(String) : [];
        const entries: unknown[] = [];
        const kinds = new Set<string>();
        for (const key of keys) {
          const ledgerKey = xdr.LedgerKey.fromXDR(key, "base64");
          kinds.add(ledgerKey.switch().name);
          const entry = this.#ledgerEntry(ledgerKey, key);
          if (entry) entries.push(entry);
        }
        detail = `getLedgerEntries(${[...kinds].sort().join("+")})`;
        result = { entries, latestLedger: this.ledger };
        break;
      }
      case "simulateTransaction": {
        const transaction = new Transaction(
          String(body.params?.transaction),
          this.#networkPassphrase,
        );
        const operation = transaction.operations[0];
        if (!operation || operation.type !== "invokeHostFunction") {
          throw new Error("fake RPC only simulates invokeContract");
        }
        const invoke = operation.func.invokeContract();
        const contractId = Address.fromScAddress(invoke.contractAddress()).toString();
        const functionName = invoke.functionName().toString();
        detail = `simulateTransaction`;
        const handler = this.#handlers.get(`${contractId}:${functionName}`);
        if (!handler) {
          throw new Error(`fake RPC has no simulation for ${contractId}:${functionName}`);
        }
        const value = handler(invoke.args());
        if (value instanceof SimulationFailure) {
          result = { latestLedger: this.ledger, error: value.message };
          break;
        }
        let retval: xdr.ScVal;
        if (value instanceof xdr.ScVal) {
          retval = value;
        } else {
          const spec = this.#specs.get(contractId);
          if (!spec) throw new Error(`fake RPC has no spec for ${contractId}`);
          retval = encodeReturn(spec, functionName, value);
        }
        result = {
          latestLedger: this.ledger,
          minResourceFee: "100",
          transactionData: new SorobanDataBuilder().build().toXDR("base64"),
          results: [{ auth: [], xdr: retval.toXDR("base64") }],
        };
        break;
      }
      case "getEvents":
        result = {
          latestLedger: this.ledger,
          oldestLedger: 1,
          latestLedgerCloseTime: "1795536348",
          oldestLedgerCloseTime: "1794936348",
          cursor: `${BigInt(this.ledger) << 32n}-0000000001`,
          events: [],
        };
        break;
      default:
        throw new Error(`fake RPC does not implement ${body.method}`);
    }
    this.#send(
      response,
      body.method,
      detail,
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
    );
  }

  #send(response: ServerResponse, method: string, detail: string, text: string): void {
    const bytes = Buffer.byteLength(text);
    this.requests.push({ method, detail, responseBytes: bytes });
    response.writeHead(200, { "content-type": "application/json", "content-length": bytes });
    response.end(text);
  }

  #ledgerEntry(ledgerKey: xdr.LedgerKey, key: string): unknown {
    const lastModified = this.ledger - 10;
    switch (ledgerKey.switch().name) {
      case "account": {
        const accountId = ledgerKey.account().accountId();
        const account = new xdr.AccountEntry({
          accountId,
          balance: xdr.Int64.fromString("500000000"),
          seqNum: xdr.Int64.fromString(FIXTURE_ACCOUNT_SEQUENCE.toString()),
          numSubEntries: 0,
          inflationDest: null,
          flags: 0,
          homeDomain: "",
          thresholds: Buffer.from([1, 0, 0, 0]),
          signers: [],
          ext: new xdr.AccountEntryExt(0),
        });
        return {
          key,
          xdr: xdr.LedgerEntryData.account(account).toXDR("base64"),
          lastModifiedLedgerSeq: lastModified,
        };
      }
      case "contractCode": {
        const hash = ledgerKey.contractCode().hash().toString("hex");
        const wasm = this.#wasm.get(hash);
        if (!wasm) return null;
        const entry = xdr.LedgerEntryData.contractCode(
          new xdr.ContractCodeEntry({
            ext: new xdr.ContractCodeEntryExt(0),
            hash: Buffer.from(hash, "hex"),
            code: wasm,
          }),
        );
        return {
          key,
          xdr: entry.toXDR("base64"),
          lastModifiedLedgerSeq: lastModified,
          liveUntilLedgerSeq: this.ledger + LIVE_UNTIL_AHEAD,
        };
      }
      case "contractData": {
        const data = ledgerKey.contractData();
        const contractId = Address.fromScAddress(data.contract()).toString();
        const instance = this.#instances.get(contractId);
        if (instance === undefined) return null;
        const hash = instance.hash;
        const executable =
          hash === "stellar-asset"
            ? xdr.ContractExecutable.contractExecutableStellarAsset()
            : xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, "hex"));
        const entry = xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: new xdr.ExtensionPoint(0),
            contract: data.contract(),
            key: data.key(),
            durability: data.durability(),
            val: xdr.ScVal.scvContractInstance(
              new xdr.ScContractInstance({
                executable,
                storage: instance.storage.map(
                  ([name, value]) =>
                    new xdr.ScMapEntry({
                      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]),
                      val: value,
                    }),
                ),
              }),
            ),
          }),
        );
        return {
          key,
          xdr: entry.toXDR("base64"),
          lastModifiedLedgerSeq: lastModified,
          liveUntilLedgerSeq: this.ledger + LIVE_UNTIL_AHEAD,
        };
      }
      default:
        return null;
    }
  }
}
