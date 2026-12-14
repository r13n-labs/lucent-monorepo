import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { Contract } from "@stellar/stellar-sdk";

import { StellarRedemptionExecutor } from "../src/redemption/stellar/redemption-executor.js";
import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { NormalizedDeployment } from "../src/shared/config/deployment-types.js";
import { createTtlRenewalBatch } from "../src/ttl/domain/renewal-plan.js";
import type { TtlObservation } from "../src/ttl/domain/ttl-target.js";
import { StellarTtlRenewalExecutor } from "../src/ttl/stellar/renewal-executor.js";
import { readProtocol30GetLatestLedgerText } from "./protocol-fixture.js";

export const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
/** Public keys from deployments/mainnet-xlm.json and the mainnet TTL keeper example. */
export const TTL_KEEPER = "GCOWL3SM7OMF3R4EEV2REO7FWWJSENXTLP65W4NM4HEJWGGM6ICRV2HK";
export const REDEEMER = "GAG4X7IZ5BVHVPCH4ZEFVDGVQ2IL4N4S3XXQDKELDZZMQLXLSASGYQGI";
export const REDEEM_AMOUNT = 10_000_000n; // 1 starUSD
export const REDEEM_MAXIMUM_FEE = 50_000_000_000_000n; // 50% of RATE_SCALE (1e14)
export const TTL_EXTEND_TO = 3_000_000;
export const TIMEOUT_SECONDS = 60;
export const CASES = ["ttl-extension", "source-account-auth"] as const;
export type CaseName = (typeof CASES)[number];

export type RecordedExchange = {
  case: CaseName;
  method: string;
  /** sha256 of the JSON-encoded request params, so a replay only answers the exact same request. */
  requestSha256: string;
  params: unknown;
  /** The unmodified JSON-RPC response body. */
  response: unknown;
};

export function requestDigest(params: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(params ?? null))
    .digest("hex");
}

export function mainnetDeployment(): NormalizedDeployment {
  return loadDeploymentManifest(
    resolve(import.meta.dirname, "../../deployments/mainnet-xlm.json"),
    {
      environment: "mainnet",
      rpcUrls: ["https://rpc.invalid"],
      submitRpcUrl: null,
      networkPassphrase: MAINNET_PASSPHRASE,
      horizonUrl: null,
    },
  );
}

/**
 * Serves JSON-RPC from `answer`. getLatestLedger always returns the committed recorded response, so
 * every time bound derived from it is deterministic whether recording or replaying.
 */
export function installRpc(
  answer: (method: string, params: unknown, digest: string) => Promise<unknown>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const body: unknown = JSON.parse(String(init?.body));
    if (typeof body !== "object" || body === null || !("method" in body)) {
      throw new Error("unexpected non-JSON-RPC request");
    }
    const method = String(body.method);
    const params = "params" in body ? body.params : null;
    const payload =
      method === "getLatestLedger"
        ? readProtocol30GetLatestLedgerText()
        : JSON.stringify(await answer(method, params, requestDigest(params)));
    return new Response(payload, { headers: { "content-type": "application/json" } });
  };
  return () => {
    globalThis.fetch = original;
  };
}

function instanceTargets(deployment: NormalizedDeployment): TtlObservation[] {
  const branch = deployment.branches[0];
  if (!branch) throw new Error("mainnet deployment has no branch");
  return [branch.contracts.branchManager, branch.contracts.troveManager].map((contractId) => ({
    id: `instance:${contractId}`,
    kind: "contract_instance",
    ledgerKeyXdr: new Contract(contractId).getFootprint().toXDR("base64"),
    contractId,
    wasmHash: null,
    roles: ["recorded-fixture"],
    branchIds: [branch.id],
    expectedWasmHash: null,
    actualWasmHash: null,
    latestLedger: 65_650_059n,
    liveUntilLedger: null,
    remainingLedgers: null,
    state: "healthy",
  }));
}

/** Keeper path: ExtendFootprintTTL over two contract instances, as the TTL renewal executor builds it. */
export async function runTtlExtension() {
  const deployment = mainnetDeployment();
  const executor = new StellarTtlRenewalExecutor({
    deployment,
    signer: null,
    sourcePublicKey: TTL_KEEPER,
    submitHeaders: {},
    feePolicy: {
      minimumInclusionFee: 100n,
      percentile: null,
      multiplierBps: 10_000n,
      flatIncrement: 0n,
      maximumTransactionFee: 50_000_000n,
    },
    transactionTimeoutSeconds: TIMEOUT_SECONDS,
    submitRpcTimeoutMs: 5_000,
  });
  return executor.prepare(createTtlRenewalBatch(TTL_EXTEND_TO, instanceTargets(deployment)));
}

/**
 * Keeper path: redeem_collateral, whose authorization entries use the transaction source account's
 * credentials. The signer only supplies the public key; prepare never signs.
 */
export async function runSourceAccountAuth() {
  const executor = new StellarRedemptionExecutor({
    deployment: mainnetDeployment(),
    signer: {
      publicKey: REDEEMER,
      assertReady: async () => {},
      signDigest: async () => {
        throw new Error("preparing a redemption must not sign");
      },
    },
    submitHeaders: {},
    feePolicy: {
      minimumInclusionFee: 100n,
      percentile: null,
      multiplierBps: 10_000n,
      flatIncrement: 0n,
      maximumTransactionFee: 50_000_000n,
    },
    transactionTimeoutSeconds: TIMEOUT_SECONDS,
    authLedgerTtl: 20,
    submitRpcTimeoutMs: 5_000,
  });
  return executor.prepare(REDEEM_AMOUNT, REDEEM_MAXIMUM_FEE);
}
