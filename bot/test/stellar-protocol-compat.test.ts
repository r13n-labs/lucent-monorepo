import { rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ledgerCloseTime } from "../src/shared/stellar/ledger-time.js";
import { createRpcServer } from "../src/shared/stellar/rpc-server.js";
import {
  PROTOCOL_30_GET_LATEST_LEDGER_FIXTURE as latestFixture,
  PROTOCOL_30_GET_LEDGERS_FIXTURE as fixture,
  readProtocol30GetLatestLedgerBody,
  readProtocol30GetLatestLedgerText,
  readProtocol30GetLedgersBody,
  readProtocol30GetLedgersText,
} from "./protocol-fixture.js";

// Every keeper reads the latest ledger (sequence and close time) before it builds a transaction,
// and the close time sets the transaction time bounds. Protocol 30 ledgers carry a StellarValue
// type that @stellar/stellar-sdk 14.6.1 cannot decode, so no keeper could sign on mainnet.
describe("Stellar protocol 30 compatibility", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stores only a raw response body: no URL, no credentials, no extra fields", () => {
    const text = readProtocol30GetLedgersText();
    expect(text).not.toContain("://");
    const body = readProtocol30GetLedgersBody();
    expect(Object.keys(body).sort()).toEqual(["id", "jsonrpc", "result"]);
    expect(Object.keys(body.result).sort()).toEqual([
      "cursor",
      "latestLedger",
      "latestLedgerCloseTime",
      "ledgers",
      "oldestLedger",
      "oldestLedgerCloseTime",
    ]);
  });

  it("decodes a recorded protocol 30 getLedgers response through rpc.Server", async () => {
    const text = readProtocol30GetLedgersText();
    const body = readProtocol30GetLedgersBody();
    // Serve the recorded bytes through the real HTTP client and JSON-RPC parsing.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(text, { headers: { "content-type": "application/json" } })),
    );
    const server = new rpc.Server("http://rpc.invalid", { allowHttp: true });

    const response = await server.getLedgers({
      startLedger: fixture.startLedger,
      pagination: { limit: 1 },
    });

    expect(response.ledgers).toHaveLength(1);
    expect(response.ledgers[0]?.sequence).toBe(fixture.startLedger);
    expect(response.ledgers[0]?.hash).toBe(fixture.hash);
    // The keepers derive their transaction time bounds from this field.
    expect(response.latestLedgerCloseTime).toBe(body.result.latestLedgerCloseTime);
    expect(BigInt(response.latestLedgerCloseTime)).toBeGreaterThan(1_700_000_000n);
  });

  it("decodes the protocol 30 ledger header and close meta", () => {
    const raw = readProtocol30GetLedgersBody().result.ledgers[0];
    if (!raw) throw new Error("fixture has no ledger");
    const header = xdr.LedgerHeaderHistoryEntry.fromXDR(raw.headerXdr, "base64").header();
    expect(header.ledgerVersion()).toBe(fixture.ledgerVersion);
    expect(header.scpValue().ext().switch().value).toBe(fixture.stellarValueTypeValue);
    expect(() => xdr.LedgerCloseMeta.fromXDR(raw.metadataXdr, "base64")).not.toThrow();
  });

  describe("getLatestLedger", () => {
    function serve(text: string) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(text, { headers: { "content-type": "application/json" } })),
      );
      return createRpcServer({ url: "http://rpc.invalid", allowHttp: true, timeoutMs: 5_000 });
    }

    it("stores only a raw response body: no URL, no credentials, no extra fields", () => {
      expect(readProtocol30GetLatestLedgerText()).not.toContain("://");
      const body = readProtocol30GetLatestLedgerBody();
      expect(Object.keys(body).sort()).toEqual(["id", "jsonrpc", "result"]);
      expect(Object.keys(body.result).sort()).toEqual([
        "closeTime",
        "headerXdr",
        "id",
        "metadataXdr",
        "protocolVersion",
        "sequence",
      ]);
    });

    it("parses the recorded protocol 30 response through the real rpc.Server parser", async () => {
      const server = serve(readProtocol30GetLatestLedgerText());

      const latest = await server.getLatestLedger();

      expect(latest.sequence).toBe(latestFixture.sequence);
      expect(latest.closeTime).toBe(latestFixture.closeTime);
      expect(latest.headerXdr.ledgerVersion()).toBe(latestFixture.ledgerVersion);
      expect(latest.headerXdr.scpValue().ext().switch().value).toBe(fixture.stellarValueTypeValue);
      // The one observation that feeds time bounds: the sequence and its close time together.
      expect(ledgerCloseTime(latest)).toBe(BigInt(latestFixture.closeTime));
    });

    it("rejects a response that only has id, sequence and protocolVersion", async () => {
      // SDK 14 accepted this shape; SDK 16 requires the header and close meta, so a keeper must
      // fail the transaction build rather than guess a close time.
      const body = readProtocol30GetLatestLedgerBody();
      const minimal = JSON.stringify({
        jsonrpc: body.jsonrpc,
        id: body.id,
        result: {
          id: body.result.id,
          sequence: body.result.sequence,
          protocolVersion: body.result.protocolVersion,
        },
      });
      await expect(serve(minimal).getLatestLedger()).rejects.toThrow();
    });
  });

  it("refuses a missing, empty or non-numeric ledger close time", () => {
    expect(ledgerCloseTime({ closeTime: "1795536348" })).toBe(1_795_536_348n);
    for (const closeTime of ["", "0", "-5", "12.5", "1e9", "abc", " 1795536348"]) {
      expect(() => ledgerCloseTime({ closeTime })).toThrow(/close time/);
    }
  });
});
