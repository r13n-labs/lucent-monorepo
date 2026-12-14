import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";

const deploymentFile = resolve(import.meta.dirname, "fixtures/local-deployment.json");
const viewer = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";

describe("runtime configuration", () => {
  it("defaults to monitor-only operation", () => {
    const config = loadConfig({
      LUCENT_DEPLOYMENT_FILE: deploymentFile,
      VIEWER_PUBLIC_KEY: viewer,
    });
    expect(config.runtime.executionEnabled).toBe(false);
    expect(config.deployment.environment).toBe("local");
    expect(config.runtime.warningRatioBps).toBe(11_000n);
    expect(config.runtime.liquidatorSecret).toBeNull();
    expect(config.runtime.eventPageSize).toBe(200);
    expect(config.runtime.botTelegramToken).toBeNull();
  });

  it("bounds the liquidation resolution quorum by configured read endpoints", () => {
    expect(() =>
      loadConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        VIEWER_PUBLIC_KEY: viewer,
        RESOLUTION_RPC_QUORUM: "2",
      }),
    ).toThrow(/quorum|RPC/i);
    expect(
      loadConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        LUCENT_RPC_URLS: "https://one.example.test,https://two.example.test",
        VIEWER_PUBLIC_KEY: viewer,
        RESOLUTION_RPC_QUORUM: "2",
      }).runtime.resolutionRpcQuorum,
    ).toBe(2);
  });
  it("requires a valid secret before local execution is enabled", () => {
    expect(() =>
      loadConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        VIEWER_PUBLIC_KEY: viewer,
        EXECUTION_ENABLED: "true",
      }),
    ).toThrow(/LIQUIDATOR_SECRET/);

    const config = loadConfig({
      LUCENT_DEPLOYMENT_FILE: deploymentFile,
      VIEWER_PUBLIC_KEY: viewer,
      EXECUTION_ENABLED: "true",
      LIQUIDATOR_SECRET: Keypair.random().secret(),
    });
    expect(config.runtime.executionEnabled).toBe(true);
  });

  it("restricts fast mode to local and requires a second gate for testnet writes", () => {
    expect(() =>
      loadConfig({
        LUCENT_ENV: "testnet",
        LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
        LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
        LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
        VIEWER_PUBLIC_KEY: viewer,
        EXECUTION_ENABLED: "true",
        LIQUIDATOR_SECRET: Keypair.random().secret(),
      }),
    ).toThrow(/ALLOW_TESTNET_EXECUTION/);
  });

  it("rejects an invalid viewer identity", () => {
    expect(() =>
      loadConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        VIEWER_PUBLIC_KEY: "not-a-stellar-account",
      }),
    ).toThrow(/VIEWER_PUBLIC_KEY/);
  });

  it("rejects environment and manifest network mismatches", () => {
    expect(() =>
      loadConfig({
        LUCENT_ENV: "testnet",
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
        LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
        VIEWER_PUBLIC_KEY: viewer,
      }),
    ).toThrow(/does not match manifest network/);
  });

  it("requires the Telegram alert token and destination as a pair", () => {
    expect(() =>
      loadConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        VIEWER_PUBLIC_KEY: viewer,
        LOG_TELEGRAM_TOKEN: "token",
      }),
    ).toThrow(/must be configured together/);
  });
});
