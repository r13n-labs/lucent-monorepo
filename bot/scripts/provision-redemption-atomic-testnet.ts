import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { Networks } from "@stellar/stellar-sdk";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";

// Deployment only. Funding and unpausing remain separate, explicit owner operations.
if (process.env.REDEMPTION_ATOMIC_DEPLOY !== "true")
  throw new Error("set REDEMPTION_ATOMIC_DEPLOY=true for testnet deployment");
const config = loadRedemptionConfig();
if (
  config.deployment.environment !== "testnet" ||
  config.deployment.networkPassphrase !== Networks.TESTNET
)
  throw new Error("testnet deployment only");
const aquarius = config.runtime.aquarius;
if (!aquarius) throw new Error("Aquarius configuration is required");
const identity = process.env.REDEMPTION_TESTNET_IDENTITY || "lucent-redemption-bot-v2";
const stellar = (args: string[]): string =>
  execFileSync(process.env.STELLAR_BIN ?? "stellar", args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  }).trim();
const account = stellar(["keys", "address", identity]);
if (account !== config.runtime.viewerPublicKey)
  throw new Error("deployment identity differs from configured operator");
const wasmPath =
  "contracts/redemption-executor/target/wasm32v1-none/release/lucent_redemption_executor.wasm";
const wasmHash = createHash("sha256").update(readFileSync(wasmPath)).digest("hex");
const cfg = {
  owner: account,
  operator: account,
  settlement: aquarius.settlementAssetSac,
  stablecoin: config.deployment.starUsd.sac,
  collateral: config.deployment.nativeXlmSac,
  registry: config.deployment.collateralRegistry,
  router: aquarius.routerId,
  buy_pool: aquarius.buyPoolId,
  buy_pool_hash: aquarius.buyPoolHash,
};
const resultPath = "config/redemption-executor-testnet.json";
const intentPath = "data/atomic/deployment-intent.json";
if (existsSync(resultPath))
  throw new Error(`deployment already recorded in ${resultPath}; reuse it`);
if (existsSync(intentPath))
  throw new Error(`deployment was already attempted; reconcile ${intentPath} before retrying`);
mkdirSync("data/atomic", { recursive: true, mode: 0o700 });
const intent = {
  network: "testnet",
  wasmPath,
  wasmHash,
  salt: randomBytes(32).toString("hex"),
  constructor: cfg,
  createdAt: new Date().toISOString(),
};
writeFileSync(intentPath, `${JSON.stringify(intent, null, 2)}\n`, { flag: "wx", mode: 0o600 });
const contractId = stellar([
  "contract",
  "deploy",
  "--wasm",
  wasmPath,
  "--optimize=false",
  "--source",
  identity,
  "--network",
  "testnet",
  "--salt",
  intent.salt,
  "--",
  "--cfg",
  JSON.stringify(cfg),
]);
if (!/^C[A-Z2-7]{55}$/.test(contractId))
  throw new Error(
    "deployment returned an unexpected contract ID; reconcile the saved deployment intent",
  );
writeFileSync(resultPath, `${JSON.stringify({ ...intent, contractId }, null, 2)}\n`, {
  flag: "wx",
});
process.stdout.write(
  `${JSON.stringify({ contractId, wasmHash, owner: account, paused: true, resultPath })}\n`,
);
