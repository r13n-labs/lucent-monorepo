import { resolve } from "node:path";

import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StellarEventSource } from "../src/liquidation/stellar/event-source.js";
import { extractTokenTransfers } from "../src/redemption/stellar/transaction-auditor.js";
import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import {
  MUXED_CONTRACT_TOPIC_PREFIX,
  UNDECODABLE_TOPIC_PREFIX,
  eventTopicText,
  isUnrepresentedTopic,
} from "../src/shared/stellar/event-topics.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import {
  StellarTtlPersistentEventSource,
  TtlUnrepresentableActorError,
} from "../src/ttl/stellar/persistent-event-source.js";
import { branch as liquidationBranch } from "./helpers.js";

const CONTRACT = "CBOUBZEXQGA3ERTECQY3LSMZPOFT2NDVZ2HPNB7JWIKKSRUG3YO3Z3E6";
const MUXED_ID = "9007199254740993";

/** A valid protocol 30 muxed contract address (ScAddressType 5) as an ScVal. */
function muxedContractScVal(): xdr.ScVal {
  return xdr.ScVal.scvAddress(
    xdr.ScAddress.scAddressTypeMuxedContract(
      new xdr.MuxedContract({
        id: xdr.Uint64.fromString(MUXED_ID),
        contractId: Address.fromString(CONTRACT).toScAddress().contractId(),
      }),
    ),
  );
}
const symbol = (value: string) => nativeToScVal(value, { type: "symbol" });
const expectedText = `${MUXED_CONTRACT_TOPIC_PREFIX}${CONTRACT}:${MUXED_ID}`;

function rawEvent(contractId: string, topics: xdr.ScVal[], index: number) {
  return {
    type: "contract",
    ledger: 100 + index,
    ledgerClosedAt: "2026-11-24T00:00:00Z",
    contractId,
    id: `${String(index).padStart(19, "0")}-0000000001`,
    pagingToken: `${String(index).padStart(19, "0")}-0000000001`,
    topic: topics.map((topic) => topic.toXDR("base64")),
    value: xdr.ScVal.scvVoid().toXDR("base64"),
    inSuccessfulContractCall: true,
    txHash: "ab".repeat(32),
    operationIndex: 0,
    transactionIndex: 0,
  };
}

/** Serves a getEvents JSON-RPC response through the real HTTP client and SDK parser. */
function serveEvents(
  events: (Omit<ReturnType<typeof rawEvent>, "inSuccessfulContractCall"> & {
    inSuccessfulContractCall?: boolean;
  })[],
  cursor = "0000000000000000200-0000000001",
): void {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      events,
      cursor,
      latestLedger: 200,
      oldestLedger: 1,
      latestLedgerCloseTime: "1000",
      oldestLedgerCloseTime: "500",
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { headers: { "content-type": "application/json" } })),
  );
}

afterEach(() => vi.unstubAllGlobals());

it("reads current RPC contract events and still ignores explicitly unsuccessful calls", async () => {
  const event = rawEvent(
    liquidationBranch.contracts.troveManager,
    [symbol("trove"), symbol("updated"), nativeToScVal(2, { type: "u32" })],
    1,
  );
  const { inSuccessfulContractCall: _legacy, ...current } = event;
  serveEvents([current, { ...event, inSuccessfulContractCall: false }]);
  const source = new StellarEventSource(new RpcPool(["http://rpc.invalid"]), 10);
  const page = await source.readPage(liquidationBranch, { startLedger: 50n });
  expect(page.events).toMatchObject([{ family: "trove", action: "updated", troveId: 2 }]);
});

describe("muxed contract address in an event topic", () => {
  it("is something SDK 16.4.1 scValToNative still cannot convert", () => {
    expect(() => scValToNative(muxedContractScVal())).toThrow(
      /Unsupported address type: scAddressTypeMuxedContract/,
    );
  });

  it("gets an explicit, reversible text form instead of an exception", () => {
    expect(eventTopicText(muxedContractScVal())).toBe(expectedText);
    expect(isUnrepresentedTopic(expectedText)).toBe(true);
    expect(eventTopicText(symbol("stability_pool"))).toBe("stability_pool");
    expect(eventTopicText(nativeToScVal(7, { type: "u32" }))).toBe("7");
    expect(eventTopicText(Address.fromString(CONTRACT).toScVal())).toBe(CONTRACT);
  });

  it("keeps the exact XDR of a nested value the SDK cannot convert", () => {
    const nested = xdr.ScVal.scvVec([muxedContractScVal()]);
    expect(() => scValToNative(nested)).toThrow(/Unsupported address type/);
    const text = eventTopicText(nested);
    expect(text).toBe(`${UNDECODABLE_TOPIC_PREFIX}scvVec:${nested.toXDR("base64")}`);
    expect(isUnrepresentedTopic(text)).toBe(true);
  });

  it("does not stall the liquidation event reader", async () => {
    serveEvents([
      rawEvent(liquidationBranch.contracts.troveManager, [symbol("trove"), symbol("updated")], 1),
      rawEvent(
        liquidationBranch.contracts.stabilityPool,
        [symbol("stability_pool"), symbol("deposit"), muxedContractScVal()],
        2,
      ),
      rawEvent(
        liquidationBranch.contracts.troveManager,
        [symbol("trove"), symbol("updated"), nativeToScVal(42, { type: "u32" })],
        3,
      ),
    ]);
    const source = new StellarEventSource(new RpcPool(["http://rpc.invalid"]), 10);

    const page = await source.readPage(liquidationBranch, { startLedger: 50n });

    expect(page.events).toHaveLength(3);
    expect(page.events[1]).toMatchObject({
      family: "stability-pool",
      action: "deposit",
      topics: ["stability_pool", "deposit", expectedText],
    });
    // The neighbours on the same page are classified as before.
    expect(page.events[2]).toMatchObject({ family: "trove", troveId: 42 });
  });
});

describe("TTL inventory reader", () => {
  const deployment = loadDeploymentManifest(
    resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
    {
      environment: "testnet",
      rpcUrls: ["https://soroban-testnet.stellar.org"],
      submitRpcUrl: null,
      networkPassphrase: "Test SDF Network ; September 2015",
      horizonUrl: null,
    },
  );
  const ttlBranch = deployment.branches[0];
  if (!ttlBranch) throw new Error("test deployment has no branch");

  it("discovers actors from current RPC events that omit the success flag", async () => {
    const event = rawEvent(
      ttlBranch.contracts.stabilityPool,
      [symbol("stability_pool"), symbol("deposit"), Address.fromString(CONTRACT).toScVal()],
      1,
    );
    const { inSuccessfulContractCall: _legacy, ...current } = event;
    serveEvents([current, { ...event, inSuccessfulContractCall: false }]);
    const source = new StellarTtlPersistentEventSource(new RpcPool(["http://rpc.invalid"]), 10);

    const page = await source.readPage(ttlBranch, { startLedger: 50n });

    expect(page.events).toHaveLength(1);
    expect(page.discoveries).toMatchObject([{ actorId: CONTRACT }]);
  });

  it.each([
    { scanned: 150n, fullPage: true },
    { scanned: 200n, fullPage: false },
  ])("checkpoints a sparse scan at ledger $scanned", async ({ scanned, fullPage }) => {
    serveEvents([], `${(scanned << 32n) | 0xffff_ffffn}-4294967295`);
    const source = new StellarTtlPersistentEventSource(new RpcPool(["http://rpc.invalid"]), 10);

    const page = await source.readPage(ttlBranch, { startLedger: 50n });

    expect(page).toMatchObject({ checkpointLedger: scanned, fullPage });
  });

  it("does not stall on a muxed contract topic of an event that names no actor", async () => {
    serveEvents([
      rawEvent(
        ttlBranch.contracts.troveManager,
        [symbol("trove"), symbol("updated"), muxedContractScVal()],
        1,
      ),
    ]);
    const source = new StellarTtlPersistentEventSource(new RpcPool(["http://rpc.invalid"]), 10);

    const page = await source.readPage(ttlBranch, { startLedger: 50n });

    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.topics[2]).toBe(expectedText);
    expect(page.discoveries).toEqual([]);
    expect(page.cursor).toBe("0000000000000000200-0000000001");
  });

  it("fails closed with a specific error when the actor itself is a muxed contract address", async () => {
    serveEvents([
      rawEvent(
        ttlBranch.contracts.stabilityPool,
        [symbol("stability_pool"), symbol("deposit"), muxedContractScVal()],
        1,
      ),
    ]);
    const source = new StellarTtlPersistentEventSource(new RpcPool(["http://rpc.invalid"]), 10);

    const failure = await source
      .readPage(ttlBranch, { startLedger: 50n })
      .catch((error: unknown) => error);

    // The pool wraps the per-endpoint error; the specific cause stays reachable and in the text.
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      message: expect.stringMatching(
        /cannot represent the actor of a stability_pool\/deposit event/,
      ),
    });
    expect(failure instanceof AggregateError && failure.errors[0]).toBeInstanceOf(
      TtlUnrepresentableActorError,
    );
  });
});

describe("transaction audit token transfers", () => {
  it("skips an event the SDK cannot convert instead of failing the audit", () => {
    const transfer = new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: Address.fromString(CONTRACT).toScAddress().contractId(),
      type: xdr.ContractEventType.contract(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [symbol("transfer"), muxedContractScVal(), muxedContractScVal()],
          data: nativeToScVal(5n, { type: "i128" }),
        }),
      ),
    });
    expect(extractTokenTransfers([[transfer]])).toEqual([]);
  });
});
