import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadTtlConfig } from "../src/ttl/config/schema.js";

const manifest = resolve(import.meta.dirname, "fixtures/testnet-deployment.json");

function environment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    LUCENT_ENV: "testnet",
    LUCENT_DEPLOYMENT_FILE: manifest,
    LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
    LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    ...overrides,
  };
}

describe("TTL config", () => {
  it("loads a read-only testnet auditor without an account or secret", () => {
    const config = loadTtlConfig(environment());
    expect(config.runtime.executionEnabled).toBe(false);
    expect(config.runtime.port).toBe(3002);
    expect(config.runtime.rpcBatchSize).toBe(50);
    expect(config.runtime.inventorySeedFile).toBeNull();
    expect(config.runtime.eventPageSize).toBe(200);
    expect(config.deployment.branchRegistrationCoordinator).toMatch(/^C/);
  });

  it("allows simulation with only a public source account", () => {
    const publicKey = Keypair.random().publicKey();
    const config = loadTtlConfig(
      environment({ TTL_EXECUTION_ENABLED: "true", TTL_SIGNER_PUBLIC_KEY: publicKey }),
    );
    expect(config.runtime).toMatchObject({
      executionEnabled: true,
      submitEnabled: false,
      signerPublicKey: publicKey,
      keeperSecret: null,
    });
  });

  it("requires all independent submission gates and a matching secret", () => {
    const keeper = Keypair.random();
    expect(() =>
      loadTtlConfig(
        environment({
          TTL_EXECUTION_ENABLED: "true",
          TTL_SUBMIT_ENABLED: "true",
          TTL_SIGNER_PUBLIC_KEY: keeper.publicKey(),
          TTL_KEEPER_SECRET: keeper.secret(),
        }),
      ),
    ).toThrow(/TTL_ALLOW_TESTNET_EXECUTION/);
    const config = loadTtlConfig(
      environment({
        TTL_EXECUTION_ENABLED: "true",
        TTL_SUBMIT_ENABLED: "true",
        TTL_ALLOW_TESTNET_EXECUTION: "true",
        TTL_SIGNER_PUBLIC_KEY: keeper.publicKey(),
        TTL_KEEPER_SECRET: keeper.secret(),
      }),
    );
    expect(config.runtime.submitEnabled).toBe(true);
  });

  it("requires ordered warning, renewal, and critical thresholds", () => {
    expect(() =>
      loadTtlConfig(
        environment({
          TTL_WARNING_LEDGERS: "100",
          TTL_RENEWAL_LEDGERS: "100",
          TTL_CRITICAL_LEDGERS: "50",
        }),
      ),
    ).toThrow(/TTL_WARNING_LEDGERS/);
  });

  it("requires the reviewed seed path and digest together", () => {
    expect(() => loadTtlConfig(environment({ TTL_INVENTORY_SEED_FILE: "./seed.json" }))).toThrow(
      /must be configured together/,
    );
    expect(() =>
      loadTtlConfig(environment({ TTL_INVENTORY_SEED_SHA256: "00".repeat(32) })),
    ).toThrow(/must be configured together/);
  });

  it("supports secret-free submission through a Unix-socket signer", () => {
    const publicKey = Keypair.random().publicKey();
    const config = loadTtlConfig(
      environment({
        TTL_EXECUTION_ENABLED: "true",
        TTL_SUBMIT_ENABLED: "true",
        TTL_ALLOW_TESTNET_EXECUTION: "true",
        TTL_SIGNER_BACKEND: "unix-socket",
        TTL_SIGNER_PUBLIC_KEY: publicKey,
        TTL_SIGNER_SOCKET_PATH: "/run/lucent-ttl/signer.sock",
      }),
    );
    expect(config.runtime).toMatchObject({
      signerBackend: "unix-socket",
      signerPublicKey: publicKey,
      signerSocketPath: "/run/lucent-ttl/signer.sock",
      keeperSecret: null,
    });
    expect(() =>
      loadTtlConfig(
        environment({
          TTL_EXECUTION_ENABLED: "true",
          TTL_SUBMIT_ENABLED: "true",
          TTL_ALLOW_TESTNET_EXECUTION: "true",
          TTL_SIGNER_BACKEND: "unix-socket",
          TTL_SIGNER_PUBLIC_KEY: publicKey,
          TTL_SIGNER_SOCKET_PATH: "relative.sock",
        }),
      ),
    ).toThrow(/must be absolute/);
  });

  it("requires full gates and a strong operator token for automation", () => {
    const keeper = Keypair.random();
    expect(() =>
      loadTtlConfig(
        environment({
          TTL_EXECUTION_ENABLED: "true",
          TTL_SUBMIT_ENABLED: "true",
          TTL_ALLOW_TESTNET_EXECUTION: "true",
          TTL_AUTOMATION_ENABLED: "true",
          TTL_KEEPER_SECRET: keeper.secret(),
          TTL_OPERATOR_TOKEN: "short",
        }),
      ),
    ).toThrow(/at least 32 characters/);
    const config = loadTtlConfig(
      environment({
        TTL_EXECUTION_ENABLED: "true",
        TTL_SUBMIT_ENABLED: "true",
        TTL_ALLOW_TESTNET_EXECUTION: "true",
        TTL_AUTOMATION_ENABLED: "true",
        TTL_KEEPER_SECRET: keeper.secret(),
        TTL_OPERATOR_TOKEN: "operator-token-that-is-at-least-32-characters",
      }),
    );
    expect(config.runtime.automationEnabled).toBe(true);
  });

  it("rejects recovery quorum and emergency policy that cannot execute", () => {
    expect(() => loadTtlConfig(environment({ TTL_RESOLUTION_RPC_QUORUM: "2" }))).toThrow(
      /cannot exceed/,
    );
    expect(() =>
      loadTtlConfig(
        environment({
          TTL_MAX_TRANSACTION_FEE_STROOPS: "1000",
          TTL_EMERGENCY_BUDGET_STROOPS: "999",
        }),
      ),
    ).toThrow(/must be at least/);
  });
});
