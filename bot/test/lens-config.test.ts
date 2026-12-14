import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { mainnetEnv } from "./rpc-budget-harness.js";

const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));
const hash = "ab".repeat(32);

const liquidation = (overrides: Record<string, string> = {}) =>
  loadConfig(mainnetEnv("mainnet-liquidation.env.example", "/tmp/lens-config.sqlite", overrides));
const redemption = (overrides: Record<string, string> = {}) =>
  loadRedemptionConfig(
    mainnetEnv("mainnet-redemption.env.example", "/tmp/lens-config.sqlite", overrides),
  );

describe("lens configuration", () => {
  it("is off in both keepers' example configurations", () => {
    expect(liquidation().runtime.lens).toBeNull();
    expect(redemption().runtime.lens).toBeNull();
  });

  it("is off when only blank values are set", () => {
    const blank = { LUCENT_LENS_CONTRACT_ID: "", LUCENT_LENS_WASM_HASH: "" };
    expect(liquidation(blank).runtime.lens).toBeNull();
    expect(redemption(blank).runtime.lens).toBeNull();
  });

  it("turns on with a pinned contract and Wasm hash, with conservative defaults", () => {
    const pinned = { LUCENT_LENS_CONTRACT_ID: contractId, LUCENT_LENS_WASM_HASH: hash };
    for (const lens of [liquidation(pinned).runtime.lens, redemption(pinned).runtime.lens]) {
      expect(lens).toEqual({
        contractId,
        wasmHash: hash,
        crossCheckIntervalMs: 60_000,
        fallbackCooldownMs: 300_000,
        maxTargets: 8,
      });
    }
  });

  it("takes the cross-check interval, the cooldown and the walk length", () => {
    const lens = liquidation({
      LUCENT_LENS_CONTRACT_ID: contractId,
      LUCENT_LENS_WASM_HASH: hash,
      LENS_CROSS_CHECK_INTERVAL_MS: "120000",
      LENS_FALLBACK_COOLDOWN_MS: "600000",
      LENS_MAX_TARGETS: "4",
    }).runtime.lens;
    expect(lens).toMatchObject({
      crossCheckIntervalMs: 120_000,
      fallbackCooldownMs: 600_000,
      maxTargets: 4,
    });
  });

  it.each([
    ["an ID without a hash", { LUCENT_LENS_CONTRACT_ID: contractId }, /configured together/],
    ["a hash without an ID", { LUCENT_LENS_WASM_HASH: hash }, /configured together/],
    [
      "an ID that is not a contract",
      {
        LUCENT_LENS_CONTRACT_ID: "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM",
        LUCENT_LENS_WASM_HASH: hash,
      },
      /valid Stellar contract ID/,
    ],
    [
      "a hash of the wrong shape",
      { LUCENT_LENS_CONTRACT_ID: contractId, LUCENT_LENS_WASM_HASH: "AB".repeat(32) },
      /64 lowercase hexadecimal/,
    ],
    [
      "a cross-check interval of a few seconds",
      {
        LUCENT_LENS_CONTRACT_ID: contractId,
        LUCENT_LENS_WASM_HASH: hash,
        LENS_CROSS_CHECK_INTERVAL_MS: "1000",
      },
      /LENS_CROSS_CHECK_INTERVAL_MS/,
    ],
    [
      "a walk longer than the contract's cap",
      { LUCENT_LENS_CONTRACT_ID: contractId, LUCENT_LENS_WASM_HASH: hash, LENS_MAX_TARGETS: "17" },
      /LENS_MAX_TARGETS/,
    ],
  ])("rejects %s", (_name, overrides, message) => {
    expect(() => liquidation(overrides)).toThrow(message);
    expect(() => redemption(overrides)).toThrow(message);
  });
});
