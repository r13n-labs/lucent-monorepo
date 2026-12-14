import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { createRedemptionSigner } from "../src/redemption/stellar/redemption-signer-factory.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import { createTtlSigner } from "../src/ttl/stellar/ttl-signer-factory.js";

const manifestPath = resolve(import.meta.dirname, "../../deployments/mainnet-xlm.json");
const keeper = "GCOWL3SM7OMF3R4EEV2REO7FWWJSENXTLP65W4NM4HEJWGGM6ICRV2HK";
const base = {
  LUCENT_ENV: "mainnet",
  LUCENT_DEPLOYMENT_FILE: manifestPath,
  LUCENT_RPC_URLS: "https://mainnet-rpc.example.org/secret-path",
  LUCENT_NETWORK_PASSPHRASE: "Public Global Stellar Network ; September 2015",
};

describe("liquidation mainnet gate", () => {
  const execution = (extra: Record<string, string> = {}) => {
    const secret = Keypair.random();
    return {
      ...base,
      VIEWER_PUBLIC_KEY: secret.publicKey(),
      EXECUTION_ENABLED: "true",
      LIQUIDATOR_SECRET: secret.secret(),
      ...extra,
    };
  };

  it("stays monitor-only by default", () => {
    const config = loadConfig({ ...base, VIEWER_PUBLIC_KEY: keeper });
    expect(config.runtime.executionEnabled).toBe(false);
    expect(config.runtime.liquidatorSecret).toBeNull();
  });

  it("blocks execution without ALLOW_MAINNET_EXECUTION", () => {
    expect(() => loadConfig(execution())).toThrow(/requires ALLOW_MAINNET_EXECUTION=true/);
    expect(() => loadConfig(execution({ ALLOW_MAINNET_EXECUTION: "false" }))).toThrow(
      /requires ALLOW_MAINNET_EXECUTION=true/,
    );
  });

  it("does not accept the testnet flag as a mainnet opt-in", () => {
    expect(() => loadConfig(execution({ ALLOW_TESTNET_EXECUTION: "true" }))).toThrow(
      /ALLOW_MAINNET_EXECUTION/,
    );
  });

  it("allows execution with the flag and still requires a valid secret", () => {
    const config = loadConfig(execution({ ALLOW_MAINNET_EXECUTION: "true" }));
    expect(config.runtime.executionEnabled).toBe(true);
    expect(() =>
      loadConfig({ ...execution({ ALLOW_MAINNET_EXECUTION: "true" }), LIQUIDATOR_SECRET: "" }),
    ).toThrow(/LIQUIDATOR_SECRET/);
  });
});

describe("redemption mainnet gate", () => {
  const signer = Keypair.random();
  const local = (extra: Record<string, string> = {}) => ({
    ...base,
    REDEMPTION_VIEWER_PUBLIC_KEY: signer.publicKey(),
    REDEMPTION_REDEEMER_SECRET: signer.secret(),
    ...extra,
  });

  it("stays monitor-only without a secret by default", () => {
    const config = loadRedemptionConfig({ ...base, REDEMPTION_VIEWER_PUBLIC_KEY: keeper });
    expect(config.runtime.executionEnabled).toBe(false);
    expect(config.runtime.redeemerSecret).toBeNull();
  });

  it("rejects a local secret without the acknowledgement flag", () => {
    expect(() => loadRedemptionConfig(local())).toThrow(
      /requires REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET=true/,
    );
  });

  it("accepts a local secret with the acknowledgement while execution stays off", () => {
    const config = loadRedemptionConfig(local({ REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: "true" }));
    expect(config.runtime.redeemerSecret).toBe(signer.secret());
    expect(config.runtime.executionEnabled).toBe(false);
  });

  it("blocks execution without REDEMPTION_ALLOW_MAINNET_EXECUTION", () => {
    expect(() =>
      loadRedemptionConfig(
        local({
          REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: "true",
          REDEMPTION_EXECUTION_ENABLED: "true",
        }),
      ),
    ).toThrow(/requires REDEMPTION_ALLOW_MAINNET_EXECUTION=true/);
  });

  it("allows prefunded execution with both flags", () => {
    const config = loadRedemptionConfig(
      local({
        REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: "true",
        REDEMPTION_ALLOW_MAINNET_EXECUTION: "true",
        REDEMPTION_EXECUTION_ENABLED: "true",
      }),
    );
    expect(config.runtime.executionEnabled).toBe(true);
    expect(config.runtime.fundingMode).toBe("prefunded");
    expect(config.runtime.requireApproval).toBe(true);
  });

  it("keeps the Aquarius cycle path blocked on mainnet", () => {
    expect(() =>
      loadRedemptionConfig(
        local({
          REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: "true",
          REDEMPTION_ALLOW_MAINNET_EXECUTION: "true",
          REDEMPTION_EXECUTION_ENABLED: "true",
          REDEMPTION_FUNDING_MODE: "aquarius",
        }),
      ),
    ).toThrow();
  });

  it("does not accept the testnet flag as a mainnet opt-in", () => {
    expect(() =>
      loadRedemptionConfig(
        local({
          REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: "true",
          REDEMPTION_ALLOW_TESTNET_EXECUTION: "true",
          REDEMPTION_EXECUTION_ENABLED: "true",
        }),
      ),
    ).toThrow(/REDEMPTION_ALLOW_MAINNET_EXECUTION/);
  });
});

describe("TTL mainnet gate", () => {
  const signer = Keypair.random();
  const local = (extra: Record<string, string> = {}) => ({
    ...base,
    TTL_SIGNER_PUBLIC_KEY: signer.publicKey(),
    TTL_KEEPER_SECRET: signer.secret(),
    ...extra,
  });

  it("loads a read-only auditor by default", () => {
    const config = loadTtlConfig(base);
    expect(config.runtime.executionEnabled).toBe(false);
    expect(config.runtime.keeperSecret).toBeNull();
  });

  it("rejects a local secret without the acknowledgement flag", () => {
    expect(() => loadTtlConfig(local())).toThrow(/requires TTL_ALLOW_MAINNET_LOCAL_SECRET=true/);
  });

  it("accepts a local secret with the acknowledgement while execution stays off", () => {
    const config = loadTtlConfig(local({ TTL_ALLOW_MAINNET_LOCAL_SECRET: "true" }));
    expect(config.runtime.keeperSecret).toBe(signer.secret());
    expect(config.runtime.executionEnabled).toBe(false);
  });

  it("blocks execution and submission without TTL_ALLOW_MAINNET_EXECUTION", () => {
    const env = local({ TTL_ALLOW_MAINNET_LOCAL_SECRET: "true", TTL_EXECUTION_ENABLED: "true" });
    expect(() => loadTtlConfig(env)).toThrow(/requires TTL_ALLOW_MAINNET_EXECUTION=true/);
    expect(() => loadTtlConfig({ ...env, TTL_SUBMIT_ENABLED: "true" })).toThrow(
      /requires TTL_ALLOW_MAINNET_EXECUTION=true/,
    );
  });

  it("allows execution with both flags and keeps submission a separate switch", () => {
    const env = local({
      TTL_ALLOW_MAINNET_LOCAL_SECRET: "true",
      TTL_ALLOW_MAINNET_EXECUTION: "true",
      TTL_EXECUTION_ENABLED: "true",
    });
    expect(loadTtlConfig(env).runtime.submitEnabled).toBe(false);
    expect(loadTtlConfig({ ...env, TTL_SUBMIT_ENABLED: "true" }).runtime.submitEnabled).toBe(true);
  });
});

describe("mainnet configuration examples", () => {
  function example(name: string): NodeJS.ProcessEnv {
    const values: NodeJS.ProcessEnv = {};
    const text = readFileSync(resolve(import.meta.dirname, `../config/${name}`), "utf8");
    for (const line of text.split("\n")) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (!match) continue;
      values[match[1]!] = match[2]!
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .replaceAll("<MAINNET_RPC_URL>", "https://mainnet-rpc.example.org/secret-path");
    }
    values.LUCENT_DEPLOYMENT_FILE = manifestPath;
    return values;
  }

  it("load as read-only keepers with every execution flag off", () => {
    const liquidation = loadConfig(example("mainnet-liquidation.env.example"));
    expect(liquidation.runtime).toMatchObject({
      environment: "mainnet",
      executionEnabled: false,
      liquidatorSecret: null,
      viewerPublicKey: keeper,
      botTelegramToken: null,
      logTelegramToken: null,
    });
    const redemption = loadRedemptionConfig(example("mainnet-redemption.env.example"));
    expect(redemption.runtime).toMatchObject({
      environment: "mainnet",
      executionEnabled: false,
      submitEnabled: false,
      automationEnabled: false,
      fundingMode: "prefunded",
      redeemerSecret: null,
      signerPublicKey: "GBS2LMDLD2WCTI6SFTRTT4CO2DETMED6F5I55XWJY6AONBCZAHIXBL2O",
    });
    const ttl = loadTtlConfig(example("mainnet-ttl.env.example"));
    expect(ttl.runtime).toMatchObject({
      environment: "mainnet",
      executionEnabled: false,
      submitEnabled: false,
      automationEnabled: false,
      keeperSecret: null,
      inventorySeedFile: null,
      signerPublicKey: "GDQM4BNO5EIDZVWPPOSH27VV4ZKKYVQKFWLL2BM63C3HMIAXYVUHJX3D",
    });
  });

  it("carry no secret material", () => {
    for (const name of [
      "mainnet-liquidation.env.example",
      "mainnet-redemption.env.example",
      "mainnet-ttl.env.example",
    ]) {
      const text = readFileSync(resolve(import.meta.dirname, `../config/${name}`), "utf8");
      expect(text).not.toMatch(/\bS[A-Z2-7]{55}\b/);
      expect(text).not.toMatch(/g\.alchemy\.com/);
    }
  });
});

describe("mainnet local-secret startup warning", () => {
  function capture(run: () => void): string {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      run();
      return write.mock.calls.map((call) => String(call[0])).join("");
    } finally {
      write.mockRestore();
    }
  }

  it("warns once per signer without secret material (redemption)", () => {
    const signer = Keypair.random();
    const config = loadRedemptionConfig({
      ...base,
      REDEMPTION_VIEWER_PUBLIC_KEY: signer.publicKey(),
      REDEMPTION_REDEEMER_SECRET: signer.secret(),
      REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: "true",
      REDEMPTION_ALLOW_MAINNET_EXECUTION: "true",
      REDEMPTION_EXECUTION_ENABLED: "true",
    });
    const output = capture(() => void createRedemptionSigner(config.runtime));
    expect(output.match(/RELAXED SIGNER RULE/g)).toHaveLength(1);
    expect(output).toContain(signer.publicKey());
    expect(output).not.toContain(signer.secret());
  });

  it("warns once per signer without secret material (TTL)", () => {
    const signer = Keypair.random();
    const config = loadTtlConfig({
      ...base,
      TTL_KEEPER_SECRET: signer.secret(),
      TTL_ALLOW_MAINNET_LOCAL_SECRET: "true",
      TTL_ALLOW_MAINNET_EXECUTION: "true",
      TTL_EXECUTION_ENABLED: "true",
      TTL_SUBMIT_ENABLED: "true",
    });
    const output = capture(() => void createTtlSigner(config.runtime));
    expect(output.match(/RELAXED SIGNER RULE/g)).toHaveLength(1);
    expect(output).toContain(signer.publicKey());
    expect(output).not.toContain(signer.secret());
  });

  it("stays silent off mainnet", () => {
    const signer = Keypair.random();
    const config = loadTtlConfig({
      LUCENT_ENV: "testnet",
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
      LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      TTL_KEEPER_SECRET: signer.secret(),
      TTL_EXECUTION_ENABLED: "true",
      TTL_SUBMIT_ENABLED: "true",
      TTL_ALLOW_TESTNET_EXECUTION: "true",
    });
    expect(capture(() => void createTtlSigner(config.runtime))).toBe("");
  });
});
