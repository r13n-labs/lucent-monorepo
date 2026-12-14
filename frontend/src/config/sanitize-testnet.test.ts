import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { sanitizeTestnetDeployment } from "./sanitize.ts";

const here = dirname(fileURLToPath(import.meta.url));
const manifestPath = resolve(here, "../../../deployments/testnet-xlm.json");

function loadManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
}

describe("sanitizeTestnetDeployment", () => {
  it("uses the production price feed without enabling mock controls", () => {
    const raw = loadManifest();
    const contracts = raw.contracts as Record<string, { address: string }>;
    const sanitized = sanitizeTestnetDeployment(raw);
    expect(sanitized.contracts.price_feed).toBe(contracts.xlm_usd_price_feed.address);
    expect(sanitized.flags.mock_oracle).toBe(false);
  });

  it("still accepts the archived mock deployment", () => {
    const raw = JSON.parse(readFileSync(
      resolve(here, "../../../deployments/archive/2026-10-08-schema10-testnet-xlm-mock.json"),
      "utf8",
    )) as Record<string, unknown>;
    const sanitized = sanitizeTestnetDeployment(raw);
    expect(sanitized.flags.mock_oracle).toBe(true);
  });

  it("rejects an ambiguous deployment with both pricing implementations", () => {
    const raw = loadManifest();
    const contracts = { ...(raw.contracts as Record<string, unknown>) };
    contracts.xlm_usd_test_oracle = contracts.xlm_usd_price_feed;
    expect(() => sanitizeTestnetDeployment({ ...raw, contracts })).toThrow(/exactly one/);
  });

  it("flattens contract addresses and fills in public testnet endpoints", () => {
    const raw = loadManifest();
    const sanitized = sanitizeTestnetDeployment(raw);

    expect(sanitized.schema_version).toBe(1);
    expect(sanitized.network.name).toBe("testnet");
    expect(sanitized.network.passphrase).toBe("Test SDF Network ; September 2015");
    expect(sanitized.network.rpc_url).toBe("https://soroban-testnet.stellar.org");

    const contracts = (raw.contracts as Record<string, { address: string }>);
    expect(sanitized.contracts.borrower_operations).toBe(
      contracts.borrower_operations.address,
    );
    for (const address of Object.values(sanitized.contracts)) {
      expect(address).toMatch(/^C[A-Z2-7]{55}$/);
    }

    // Local-only affordances (agent mode) must stay off on testnet.
    expect(sanitized.flags.local_network).toBe(false);
  });

  it("drops accounts and never emits a secret seed", () => {
    const sanitized = sanitizeTestnetDeployment(loadManifest());
    const json = JSON.stringify(sanitized);

    expect(json).not.toContain("accounts");
    expect(json).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    expect(Object.keys(sanitized)).not.toContain("accounts");
  });

  it("rejects a manifest for the wrong network", () => {
    const raw = { ...loadManifest(), network: "mainnet" };
    expect(() => sanitizeTestnetDeployment(raw)).toThrow(/network must be "testnet"/);
  });

  it("rejects a contract entry with no address", () => {
    const raw = loadManifest();
    const contracts = { ...(raw.contracts as Record<string, unknown>) };
    contracts.stability_pool = { wasm: "x" };
    expect(() => sanitizeTestnetDeployment({ ...raw, contracts })).toThrow(
      /contracts\.stability_pool\.address/,
    );
  });
});
