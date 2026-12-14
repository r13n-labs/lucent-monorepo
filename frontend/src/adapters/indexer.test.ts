import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { attachIndexer, sanitizeLocalDeployment } from "@/config/sanitize.ts";
import { discoverWalletVaults, fetchIndexedVaultPage, indexerQuery, validateIndexerState, utcTimestamp, validId } from "./indexer.ts";

const config = sanitizeLocalDeployment(JSON.parse(readFileSync(new URL("../test/fixtures/deployment-with-secrets.json", import.meta.url), "utf8")));
const book = { network: config.network.name, passphrase: config.network.passphrase,
  assets: { nativeXlmSac: config.assets.native_xlm_sac, starUsdSac: config.assets.star_usd.sac },
  contracts: config.contracts, fingerprint: "a".repeat(64) };
const configured = attachIndexer(config, "http://localhost:3001", book);
const state = () => ({ fingerprint: book.fingerprint, discoveryComplete: true, indexedLedger: 100,
  lastSuccessfulReadAt: new Date().toISOString(), historyMode: "partialHistory" });
const node = (id: number) => ({ troveId: id, owner: "owner", status: "Active", collateral: "9007199254740993123",
  recordedDebt: null, annualInterestRate: "5000000000000", observedLedger: 100, observedAt: new Date().toISOString() });
const respond = (nodes = [node(1)]) => new Response(JSON.stringify({ data: { indexerState: state(), troveObservations: { nodes } } }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("indexer deployment safety", () => {
  it("copies only bound public endpoint metadata", () => {
    expect(configured.indexer).toEqual({ url: "http://localhost:3001/", fingerprint: book.fingerprint });
    expect(configured.fingerprint).not.toBe(config.fingerprint);
  });
  it("rejects another deployment or credential-bearing endpoint", () => {
    expect(() => attachIndexer(config, "https://example.com", { ...book, passphrase: "other" })).toThrow("match");
    expect(() => attachIndexer(config, "https://example.com", { ...book, contracts: {} })).toThrow("mismatch");
    for (const url of ["https://user:password@example.com", "https://example.com?token=x", "http://example.com", "javascript:alert(1)"]) {
      expect(() => attachIndexer(config, url, book)).toThrow();
    }
  });
  it("allows loopback indexers only when explicitly enabled for local validation", () => {
    const testnet = { ...config, network: { ...config.network, name: "testnet" }, flags: { ...config.flags, local_network: false } };
    expect(() => attachIndexer(testnet, "http://127.0.0.1:3002", { ...book, network: "testnet" })).toThrow();
    expect(attachIndexer(testnet, "http://127.0.0.1:3002", { ...book, network: "testnet" }, { allowLoopback: true }).indexer?.url)
      .toBe("http://127.0.0.1:3002/");
  });
  it("rejects stale, incomplete and wrong-fingerprint states", () => {
    expect(() => validateIndexerState(configured, { ...state(), fingerprint: "other" })).toThrow("mismatch");
    expect(() => validateIndexerState(configured, { ...state(), discoveryComplete: false })).toThrow("stale");
    expect(() => validateIndexerState(configured, { ...state(), lastSuccessfulReadAt: "2000-01-01T00:00:00" })).toThrow("stale");
    expect(() => validateIndexerState(configured, { ...state(), indexedLedger: NaN })).toThrow("stale");
    expect(utcTimestamp("2026-09-07T10:00:00")).toBe(Date.parse("2026-09-07T10:00:00Z"));
  });
});

describe("bounded owner discovery", () => {
  it("paginates by ID and preserves integer strings and null economics", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(respond(Array.from({ length: 50 }, (_, i) => node(i + 1))))
      .mockResolvedValueOnce(respond([node(99)]));
    vi.stubGlobal("fetch", fetcher);
    const result = await discoverWalletVaults(configured, "owner");
    expect(result.ids).toHaveLength(51);
    expect(result.ids.at(-1)).toBe(99);
    const request = JSON.parse(fetcher.mock.calls[1][1].body);
    expect(request.variables.after).toBe(50);
    expect(request.variables.owner).toEqual({ equalTo: "owner" });
  });
  it("does not treat GraphQL or HTTP errors as empty results", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {}, errors: [{ message: "bad" }] }))));
    await expect(indexerQuery(configured, "", {})).rejects.toThrow("query failed");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));
    await expect(indexerQuery(configured, "", {})).rejects.toThrow("503");
  });
  it("rejects repeated cursors, wrong owners, and unsafe IDs", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond([node(1)])));
    await expect(fetchIndexedVaultPage(configured, 1)).rejects.toThrow("Invalid");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond([node(2)])));
    await expect(fetchIndexedVaultPage(configured, 0, "someone-else")).rejects.toThrow("Invalid");
    expect(validId(0x100000000)).toBe(false);
    expect(validId(0xffffffff)).toBe(true);
    expect(validId(1.5)).toBe(false);
  });
  it("preserves base-unit amounts above the JS safe integer boundary", async () => {
    const fetcher = vi.fn().mockResolvedValue(respond());
    vi.stubGlobal("fetch", fetcher);
    const result = await fetchIndexedVaultPage(configured);
    expect(result.nodes[0].collateral).toBe("9007199254740993123");
    expect(result.nodes[0].recordedDebt).toBeNull();
    const request = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(request.variables).toEqual({ branch: config.assets.native_xlm_sac, after: 0 });
    expect(request.query).not.toContain("owner: $owner");
  });
});
