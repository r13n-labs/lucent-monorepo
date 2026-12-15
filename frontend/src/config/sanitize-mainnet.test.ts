import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { publishedDeployment } from "./published-deployment.ts";
import { attachIndexer, sanitizeMainnetDeployment } from "./sanitize.ts";

const here = dirname(fileURLToPath(import.meta.url));
const manifestPath = resolve(here, "../../../deployments/mainnet-xlm.json");

function loadManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
}

describe("sanitizeMainnetDeployment", () => {
  it("uses public mainnet endpoints and the production price feed", () => {
    const raw = loadManifest();
    const contracts = raw.contracts as Record<string, { address: string }>;
    const sanitized = sanitizeMainnetDeployment(raw);

    expect(sanitized.network).toEqual({
      name: "mainnet",
      passphrase: "Public Global Stellar Network ; September 2015",
      rpc_url: "https://soroban-rpc.mainnet.stellar.gateway.fm",
      horizon_url: "https://horizon.stellar.org",
      friendbot_url: null,
    });
    expect(sanitized.contracts.price_feed).toBe(contracts.xlm_usd_price_feed.address);
    expect(sanitized.contracts.trove_manager).toBe(contracts.trove_manager.address);
    expect(sanitized.flags).toEqual({ local_network: false, mock_oracle: false });
  });

  it("drops accounts, signing records and secrets", () => {
    const json = JSON.stringify(sanitizeMainnetDeployment(loadManifest()));
    expect(json).not.toContain("accounts");
    expect(json).not.toContain("signing");
    expect(json).not.toMatch(/\bS[A-Z2-7]{55}\b/);
  });

  it("rejects a test oracle on mainnet", () => {
    const raw = loadManifest();
    const contracts = { ...(raw.contracts as Record<string, unknown>) };
    contracts.xlm_usd_test_oracle = contracts.xlm_usd_price_feed;
    delete contracts.xlm_usd_price_feed;
    expect(() => sanitizeMainnetDeployment({ ...raw, contracts })).toThrow(/production price feed/);
  });

  it("rejects a manifest for another network", () => {
    expect(() => sanitizeMainnetDeployment({ ...loadManifest(), network: "testnet" }))
      .toThrow(/network must be "public"/);
  });

  it("publishes the address list with every manifest contract and both asset contracts", () => {
    const raw = loadManifest();
    const sanitized = sanitizeMainnetDeployment(raw);
    const published = publishedDeployment("mainnet", raw, sanitized) as Record<string, unknown>;
    const contracts = published.contracts as Record<string, string>;
    expect(Object.keys(contracts)).toEqual([...Object.keys(raw.contracts as object), "native_xlm_sac", "star_usd_sac"]);
    expect(published.contract_count).toBe(Object.keys(contracts).length);
    expect(published.indexer_graphql).toBeNull();
    expect(JSON.stringify(published)).not.toContain("accounts");
  });

  it("binds only an indexer address book for the same mainnet deployment", () => {
    const sanitized = sanitizeMainnetDeployment(loadManifest());
    const book = {
      network: "mainnet",
      passphrase: sanitized.network.passphrase,
      assets: { nativeXlmSac: sanitized.assets.native_xlm_sac, starUsdSac: sanitized.assets.star_usd.sac },
      contracts: sanitized.contracts,
      fingerprint: "a".repeat(64),
    };
    const url = "https://aws1.r13n.dev/lucent-subgraph-mainnet";
    expect(attachIndexer(sanitized, url, book).indexer).toEqual({ url, fingerprint: "a".repeat(64) });
    expect(() => attachIndexer(sanitized, url, { ...book, network: "testnet" })).toThrow(/does not match/);
    expect(() => attachIndexer(sanitized, url,
      { ...book, contracts: { ...sanitized.contracts, trove_manager: sanitized.contracts.active_pool } }))
      .toThrow(/trove_manager/);
  });
});
