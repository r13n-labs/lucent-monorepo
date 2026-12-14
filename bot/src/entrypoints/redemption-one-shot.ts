import { randomUUID } from "node:crypto";

import { loadRedemptionConfig } from "../redemption/config/schema.js";
import type { RedemptionAttempt } from "../redemption/domain/attempt.js";
import { RedemptionExecutionService } from "../redemption/services/execution-service.js";
import { StellarRedemptionExecutor } from "../redemption/stellar/redemption-executor.js";
import { StellarRedemptionReader } from "../redemption/stellar/redemption-reader.js";
import { createRedemptionSigner } from "../redemption/stellar/redemption-signer-factory.js";
import { RedemptionSqliteStore } from "../redemption/storage/sqlite-store.js";
import { prettyJson as json } from "../shared/serialization/json.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

function publicAttempt(attempt: RedemptionAttempt): unknown {
  const {
    preflightJson,
    signedEnvelopeXdr,
    simulationResultJson,
    submissionResponseJson,
    ...safe
  } = attempt;
  return {
    ...safe,
    preflightPersisted: preflightJson.length > 0,
    signedEnvelopePersisted: signedEnvelopeXdr !== null,
    simulationResultPersisted: simulationResultJson !== null,
    submissionResponsePersisted: submissionResponseJson !== null,
  };
}

function option(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(value)) throw new Error(`${name} has an invalid format`);
  return value;
}

async function main(): Promise<void> {
  const config = loadRedemptionConfig();
  const attemptId = option("--attempt-id");
  if (config.runtime.submitEnabled && !attemptId) {
    throw new Error(
      "submitted one-shot execution requires --attempt-id <stable-id>; reuse it after any restart",
    );
  }
  const rpcLimiters = new RpcLimiterRegistry(config.runtime.rpcLimiter);
  const rpcPool = new RpcPool(config.deployment.rpcUrls, config.runtime.rpcHeaders, {
    limiters: rpcLimiters,
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    failureThreshold: config.runtime.rpcFailureThreshold,
    cooldownMs: config.runtime.rpcCooldownMs,
  });
  const reader = new StellarRedemptionReader(
    config.deployment,
    config.runtime.viewerPublicKey,
    rpcPool,
    config.runtime.rpcHeaders,
  );
  if (!config.runtime.executionEnabled) {
    process.stdout.write(`${json(await reader.readSnapshot(config.runtime.amount))}\n`);
    return;
  }

  const signer = createRedemptionSigner(config.runtime);
  if (!signer) throw new Error("redemption signer is unavailable");
  const executor = new StellarRedemptionExecutor({
    deployment: config.deployment,
    signer,
    submitHeaders: config.runtime.submitRpcHeaders,
    feePolicy: {
      minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
      percentile: config.runtime.inclusionFeePercentile,
      multiplierBps: config.runtime.inclusionFeeMultiplierBps,
      flatIncrement: config.runtime.inclusionFeeFlatStroops,
      maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
    },
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    authLedgerTtl: config.runtime.authLedgerTtl,
    submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
    resolutionRpcPool: rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
  });
  const processLock = new ProcessLock(config.runtime.dataPath, randomUUID());
  let store: RedemptionSqliteStore | null = null;

  try {
    processLock.acquire();
    store = new RedemptionSqliteStore(config.runtime.dataPath);
    store.verifyIntegrity();
    const execution = new RedemptionExecutionService(config, reader, executor, store);
    const outcome = await execution.run({}, attemptId ?? undefined);
    if (
      outcome.mode === "submitted" &&
      (outcome.attempt.state !== "Confirmed" ||
        !outcome.attempt.result ||
        outcome.attempt.result.redeemedDebt <= 0n)
    ) {
      throw new Error(`redemption attempt ended in ${outcome.attempt.state} without redeemed debt`);
    }
    process.stdout.write(
      `${json({
        mode: outcome.mode === "submitted" ? "executed" : outcome.mode,
        attempt: publicAttempt(outcome.attempt),
        projected: outcome.projected,
        evidence: outcome.evidence,
      })}\n`,
    );
  } finally {
    try {
      store?.close();
    } finally {
      processLock.release();
    }
  }
}

void main().catch((error) => {
  process.stderr.write(
    `redemption one-shot failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
