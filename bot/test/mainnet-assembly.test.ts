import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { createRpcServer } from "../src/shared/stellar/rpc-server.js";
import {
  CASES,
  type CaseName,
  MAINNET_PASSPHRASE,
  type RecordedExchange,
  TIMEOUT_SECONDS,
  installRpc,
  runSourceAccountAuth,
  runTtlExtension,
} from "./assembly-cases.js";

type Expected = {
  provenance: Record<string, unknown>;
  cases: Record<CaseName, { assembledEnvelopeXdr: string; transactionHash: string; fee: string }>;
};

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures", name), "utf8"));
}
const exchanges = readFixture<RecordedExchange[]>("mainnet-assembly-exchanges.json");
const expected = readFixture<Expected>("mainnet-assembly-expected.json");
// getLatestLedger close time of the committed recorded response (ledger 65650059).
const RECORDED_CLOSE_TIME = 1_795_536_348n;

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function exchangesFor(name: CaseName): RecordedExchange[] {
  return exchanges.filter((exchange) => exchange.case === name);
}

function replay(name: CaseName): { unanswered: () => string[] } {
  const pending = new Map(
    exchangesFor(name).map((exchange) => [
      `${exchange.method}:${exchange.requestSha256}`,
      exchange,
    ]),
  );
  restore = installRpc(async (method, _params, digest) => {
    const exchange = pending.get(`${method}:${digest}`);
    pending.delete(`${method}:${digest}`);
    if (!exchange) throw new Error(`no recorded response for this ${method} request (${digest})`);
    return exchange.response;
  });
  return { unanswered: () => [...pending.keys()] };
}

/** Parses the recorded simulateTransaction response with the real SDK and assembles the request. */
async function assembleRecorded(name: CaseName) {
  const exchange = exchangesFor(name).find(
    (candidate) => candidate.method === "simulateTransaction",
  );
  const params = exchange?.params;
  if (typeof params !== "object" || params === null || !("transaction" in params)) {
    throw new Error("recorded simulateTransaction request has no transaction");
  }
  const base = TransactionBuilder.fromXDR(String(params.transaction), MAINNET_PASSPHRASE);
  if (!(base instanceof Transaction))
    throw new Error("recorded request is not a plain transaction");
  restore = installRpc(async () => exchange?.response);
  const simulation = await createRpcServer({
    url: "https://rpc.invalid",
    timeoutMs: 5_000,
  }).simulateTransaction(base);
  restore();
  restore = null;
  return { base, simulation, assembled: rpc.assembleTransaction(base, simulation).build() };
}

describe("recorded mainnet simulations assemble to the expected bytes", () => {
  it("stores only response bodies: no URL and no credentials", () => {
    const text = readFileSync(
      resolve(import.meta.dirname, "fixtures/mainnet-assembly-exchanges.json"),
      "utf8",
    );
    expect(text).not.toContain("://");
    expect(JSON.stringify(expected)).not.toContain("://");
    expect(new Set(exchanges.map((exchange) => exchange.method))).toEqual(
      new Set(["getLedgerEntries", "simulateTransaction"]),
    );
  });

  it.each(CASES)("%s: the installed SDK assembles the exact recorded envelope", async (name) => {
    const { assembled } = await assembleRecorded(name);
    expect(assembled.toXDR()).toBe(expected.cases[name].assembledEnvelopeXdr);
    expect(assembled.hash().toString("hex")).toBe(expected.cases[name].transactionHash);
    expect(assembled.fee).toBe(expected.cases[name].fee);
  });

  it("source-account-auth: authorization is the transaction source account's", async () => {
    const { assembled, simulation } = await assembleRecorded("source-account-auth");
    if (!rpc.Api.isSimulationSuccess(simulation)) throw new Error("recorded simulation failed");
    const operation = assembled.toEnvelope().v1().tx().operations()[0]?.body();
    expect(operation?.switch()).toEqual(xdr.OperationType.invokeHostFunction());
    const auth = operation?.invokeHostFunctionOp().auth() ?? [];
    expect(auth).toHaveLength(1);
    expect(auth[0]?.credentials().switch()).toEqual(
      xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount(),
    );
    expect(simulation.result?.auth).toHaveLength(1);
  });

  it("ttl-extension: one read-only ExtendFootprintTTL operation", async () => {
    const { assembled } = await assembleRecorded("ttl-extension");
    const operation = assembled.toEnvelope().v1().tx().operations()[0]?.body();
    expect(assembled.operations).toHaveLength(1);
    expect(operation?.switch()).toEqual(xdr.OperationType.extendFootprintTtl());
    const data = assembled.toEnvelope().v1().tx().ext().sorobanData();
    expect(data.resources().footprint().readWrite()).toHaveLength(0);
    expect(data.resources().footprint().readOnly()).toHaveLength(2);
  });
});

describe("the keeper code paths build the recorded transactions", () => {
  it("the TTL renewal executor sends the recorded requests and prices the recorded simulation", async () => {
    const recorded = replay("ttl-extension");
    const prepared = await runTtlExtension();

    // Every recorded request was reproduced byte for byte, and no other request was made.
    expect(recorded.unanswered()).toEqual([]);
    expect(prepared.totalFee).toBe(BigInt(expected.cases["ttl-extension"].fee));
    // maxTime comes from the one getLatestLedger observation: its close time plus the timeout.
    expect(prepared.minTime).toBe(0n);
    expect(prepared.maxTime).toBe(RECORDED_CLOSE_TIME + BigInt(TIMEOUT_SECONDS));
  });

  it("the redemption executor sends the recorded requests and prices the recorded simulation", async () => {
    const recorded = replay("source-account-auth");
    const prepared = await runSourceAccountAuth();

    expect(recorded.unanswered()).toEqual([]);
    expect(prepared.totalFee).toBe(BigInt(expected.cases["source-account-auth"].fee));
    expect(prepared.minTime).toBe(0n);
    expect(prepared.maxTime).toBe(RECORDED_CLOSE_TIME + BigInt(TIMEOUT_SECONDS));
  });

  it.each([
    ["ttl-extension", runTtlExtension],
    ["source-account-auth", runSourceAccountAuth],
  ] as const)(
    "%s: the close time is sampled once, after the other reads and right before simulation",
    async (name, run) => {
      replay(name);
      const methods: string[] = [];
      const inner = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const body: unknown = JSON.parse(String(init?.body));
        if (typeof body === "object" && body !== null && "method" in body) {
          methods.push(String(body.method));
        }
        return inner(input, init);
      };
      await run();
      expect(methods.filter((method) => method === "getLatestLedger")).toHaveLength(1);
      expect(methods).not.toContain("getLedgers");
      // The deadline is this close time plus the timeout, so reads that take time must come first.
      expect(methods.indexOf("getLatestLedger")).toBe(methods.indexOf("simulateTransaction") - 1);
    },
  );
});
