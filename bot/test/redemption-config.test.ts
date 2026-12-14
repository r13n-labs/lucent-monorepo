import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";

const deploymentFile = resolve(import.meta.dirname, "fixtures/local-deployment.json");
const viewer = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";
const testnetDeploymentFile = resolve(import.meta.dirname, "fixtures/testnet-deployment.json");
const aquariusEnvironment = {
  LUCENT_ENV: "testnet",
  LUCENT_DEPLOYMENT_FILE: testnetDeploymentFile,
  LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
  LUCENT_SUBMIT_RPC_URL: "https://soroban-testnet.stellar.org",
  LUCENT_HORIZON_URL: "https://horizon-testnet.stellar.org",
  LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
  REDEMPTION_FUNDING_MODE: "aquarius",
  REDEMPTION_AQUARIUS_API_URL: "https://amm-api-testnet.aqua.network/api/external/v2",
  REDEMPTION_AQUARIUS_ROUTER_ID: "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD",
  REDEMPTION_AQUARIUS_ROUTER_WASM_SHA256:
    "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3",
  REDEMPTION_SETTLEMENT_ASSET_CODE: "USDC",
  REDEMPTION_SETTLEMENT_ASSET_ISSUER: "GAHPYWLK6YRN7CVYZOO4H3VDRZ7PVF5UJGLZCSPAEIKJE2XSWF5LAGER",
  REDEMPTION_SETTLEMENT_ASSET_SAC: "CAZRY5GSFBFXD7H6GAFBA5YGYQTDXU4QKWKMYFWBAZFUCURN3WKX6LF5",
  REDEMPTION_AQUARIUS_BUY_POOL_ID: "CD5RDA7NGABBS5N6C7MHI2IZVUYXIHUKTUU6D422Q2DZXYDCI6M75VQ5",
  REDEMPTION_AQUARIUS_BUY_POOL_HASH:
    "b5dc022856262161447a4bc2ab1e98672ef2dbd1fc9b8c85b13ac92970bfb210",
  REDEMPTION_AQUARIUS_POOL_WASM_SHA256_ALLOWLIST:
    "22dff7242d2bc0ea4a4727b4b2cac33b188304d5945740ad24d8a33a5d22741e,d691135aade93ff0f7c229e009cde042130a05124cf7202b03d11246b4f9b473",
  REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST:
    "CA3ONLQ2ICEVLKPN6DVOISTH4P2Q6K5EDH6RFTVVQ3LCJ6CZLT2FD466,CCPRHABYS45EJUFUW6BQ26JCP7KDX76XMHASKC2IHSNIHQGWISTQXUM5,CDRT5VO5HMEBOLRAPZYSCFAKH2YB44BMBEG6EKKFTB2VHBFGBVIZLXCR",
} as const;

describe("redemption configuration", () => {
  it("defaults to monitor-only with a one-starUSD quote", () => {
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: deploymentFile,
      REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
    });
    expect(config.runtime.executionEnabled).toBe(false);
    expect(config.runtime.submitEnabled).toBe(false);
    expect(config.runtime.automationEnabled).toBe(false);
    expect(config.runtime.cycleExecutionEnabled).toBe(false);
    expect(config.runtime.requireApproval).toBe(true);
    expect(config.runtime.approvalTtlMs).toBe(300_000);
    expect(config.runtime.policyRetryMs).toBe(60_000);
    expect(config.runtime.amount).toBe(10_000_000n);
    expect(config.runtime.maximumFeeBps).toBe(500n);
    expect(config.runtime.rpcTimeoutMs).toBe(10_000);
    expect(config.runtime.resolutionRpcQuorum).toBe(1);
  });

  it("requires a secret for execution and a separate submission switch", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
        REDEMPTION_EXECUTION_ENABLED: "true",
      }),
    ).toThrow(/REDEMPTION_REDEEMER_SECRET/);

    expect(() =>
      loadRedemptionConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
        REDEMPTION_SUBMIT_ENABLED: "true",
      }),
    ).toThrow(/requires REDEMPTION_EXECUTION_ENABLED/);
  });

  it("derives the viewer from the execution signer when it is omitted", () => {
    const secret = Keypair.random().secret();
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: deploymentFile,
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_REDEEMER_SECRET: secret,
    });
    expect(config.runtime.viewerPublicKey).toBe(Keypair.fromSecret(secret).publicKey());
  });

  it("supports secret-free execution through an external Unix-socket signer", () => {
    const signer = Keypair.random().publicKey();
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: deploymentFile,
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_SIGNER_BACKEND: "unix-socket",
      REDEMPTION_SIGNER_PUBLIC_KEY: signer,
      REDEMPTION_SIGNER_SOCKET_PATH: "/run/lucent/redemption-signer.sock",
    });
    expect(config.runtime).toMatchObject({
      signerBackend: "unix-socket",
      signerPublicKey: signer,
      signerSocketPath: "/run/lucent/redemption-signer.sock",
      redeemerSecret: null,
      viewerPublicKey: signer,
    });
  });

  it("forbids mixing an external signer with an environment secret", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
        REDEMPTION_SIGNER_BACKEND: "unix-socket",
        REDEMPTION_SIGNER_PUBLIC_KEY: viewer,
        REDEMPTION_SIGNER_SOCKET_PATH: "/run/lucent/redemption-signer.sock",
        REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
      }),
    ).toThrow(/forbids REDEMPTION_REDEEMER_SECRET/);
  });

  it("requires the execution viewer and signer identities to match", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_EXECUTION_ENABLED: "true",
        REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
      }),
    ).toThrow(/viewer public key must match/);
  });

  it("requires an explicit acknowledgement for an environment secret in every mainnet mode", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_ENV: "mainnet",
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
        REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
      }),
    ).toThrow(/requires REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET=true/);
  });

  it("keeps mainnet execution disabled unless it is explicitly allowed", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_ENV: "mainnet",
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_EXECUTION_ENABLED: "true",
        REDEMPTION_SIGNER_BACKEND: "unix-socket",
        REDEMPTION_SIGNER_PUBLIC_KEY: viewer,
        REDEMPTION_SIGNER_SOCKET_PATH: "/run/lucent/redemption-signer.sock",
      }),
    ).toThrow(/requires REDEMPTION_ALLOW_MAINNET_EXECUTION=true/);
  });

  it("rejects a transaction-resolution quorum larger than the read RPC set", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
        LUCENT_RPC_URLS: "http://127.0.0.1:8000/soroban/rpc,http://127.0.0.1:8001/soroban/rpc",
        REDEMPTION_RESOLUTION_RPC_QUORUM: "3",
      }),
    ).toThrow(/cannot exceed the configured read RPC count/);
  });

  it("requires all execution gates and a strong operator token for automation", () => {
    const secret = Keypair.random().secret();
    const base = {
      LUCENT_DEPLOYMENT_FILE: deploymentFile,
      REDEMPTION_REDEEMER_SECRET: secret,
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_SUBMIT_ENABLED: "true",
      REDEMPTION_AUTOMATION_ENABLED: "true",
    };
    expect(() => loadRedemptionConfig(base)).toThrow(/OPERATOR_TOKEN/);

    const config = loadRedemptionConfig({
      ...base,
      REDEMPTION_OPERATOR_TOKEN: "a".repeat(32),
      REDEMPTION_APPROVAL_TTL_MS: "60000",
    });
    expect(config.runtime.automationEnabled).toBe(true);
    expect(config.runtime.approvalTtlMs).toBe(60_000);
  });

  it("fails closed unless every Aquarius identity and compatibility pin is configured", () => {
    expect(() =>
      loadRedemptionConfig({
        LUCENT_DEPLOYMENT_FILE: deploymentFile,
        REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
        REDEMPTION_FUNDING_MODE: "aquarius",
      }),
    ).toThrow(/missing configuration/);

    const config = loadRedemptionConfig(aquariusEnvironment);
    expect(config.runtime.fundingMode).toBe("aquarius");
    expect(config.runtime.aquarius).toMatchObject({
      settlementAssetCode: "USDC",
      buySlippageBps: 100n,
      sellSlippageBps: 100n,
      maximumRouteHops: 4,
    });
  });

  it("derives the settlement SAC from its classic asset identity", () => {
    expect(() =>
      loadRedemptionConfig({
        ...aquariusEnvironment,
        REDEMPTION_SETTLEMENT_ASSET_SAC: "CCTSOUSN26X2KQ5CIYGEFDQNJ5ITJBTCRYGI75OPPSU7JGDZF3IV43XX",
      }),
    ).toThrow(/derive to the configured SAC/);
  });

  it("rejects Aquarius API URLs with query or fragment ambiguity", () => {
    expect(() =>
      loadRedemptionConfig({
        ...aquariusEnvironment,
        REDEMPTION_AQUARIUS_API_URL:
          "https://amm-api-testnet.aqua.network/api/external/v2?redirect=unexpected",
      }),
    ).toThrow(/without credentials, query, or fragment/);
  });

  it("requires a separate full-cycle execution gate", () => {
    expect(() =>
      loadRedemptionConfig({
        ...aquariusEnvironment,
        REDEMPTION_CYCLE_EXECUTION_ENABLED: "true",
      }),
    ).toThrow(/requires redemption execution and submission/);
  });
});

const automaticEnvironment = {
  ...aquariusEnvironment,
  REDEMPTION_SIZING_MODE: "automatic",
  REDEMPTION_SIZING_MIN_BASE_UNITS: "1000000",
  REDEMPTION_SIZING_MAX_BASE_UNITS: "10000000",
  REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT: "12000000",
  REDEMPTION_CYCLE_DAILY_SPEND_LIMIT: "24000000",
};
describe("automatic sizing configuration", () => {
  it("requires explicit capital limits and preserves safe execution defaults", () => {
    const config = loadRedemptionConfig(automaticEnvironment);
    expect(config.runtime.aquarius?.sizing?.maximumAmount).toBe(10000000n);
    expect(config.runtime.requireApproval).toBe(true);
    expect(config.runtime.submitEnabled).toBe(false);
    expect(() =>
      loadRedemptionConfig({
        ...automaticEnvironment,
        REDEMPTION_CYCLE_DAILY_SPEND_LIMIT: undefined,
      }),
    ).toThrow(/explicit/);
  });
  it.each([
    { REDEMPTION_SIZING_MIN_BASE_UNITS: "20000000" },
    { REDEMPTION_CYCLE_DAILY_SPEND_LIMIT: "1" },
    { REDEMPTION_SIZING_MAX_CANDIDATES: "1000" },
    { REDEMPTION_SIZING_MAX_BASE_UNITS: (1n << 127n).toString() },
    { REDEMPTION_CYCLE_MIN_PROFIT_BPS: "0" },
    { REDEMPTION_FUNDING_MODE: "prefunded" },
  ])("rejects contradictory or unbounded configuration %j", (change) => {
    expect(() => loadRedemptionConfig({ ...automaticEnvironment, ...change })).toThrow();
  });
});
