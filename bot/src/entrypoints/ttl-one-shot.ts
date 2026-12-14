import { randomUUID } from "node:crypto";

import { prettyJson as json } from "../shared/serialization/json.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";
import { loadTtlConfig } from "../ttl/config/schema.js";
import type { TtlRenewalAttempt } from "../ttl/domain/renewal-attempt.js";
import { type TtlRenewalBatch, TtlRenewalPlanner } from "../ttl/domain/renewal-plan.js";
import { TtlRenewalPreparationError } from "../ttl/ports/renewal-executor.js";
import {
  type TtlRenewalCheckpoint,
  isTtlRenewalCheckpoint,
} from "../ttl/services/fault-injection.js";
import { createTtlPersistentInventoryRuntime } from "../ttl/services/persistent-inventory-runtime.js";
import type { TtlRenewalExecutionOutcome } from "../ttl/services/renewal-execution-service.js";
import { TtlRenewalExecutionService } from "../ttl/services/renewal-execution-service.js";
import { StellarTtlRenewalExecutor } from "../ttl/stellar/renewal-executor.js";
import { StellarTtlAuditor } from "../ttl/stellar/ttl-auditor.js";
import { createTtlSigner } from "../ttl/stellar/ttl-signer-factory.js";
import { TtlSqliteStore } from "../ttl/storage/sqlite-store.js";

function publicAttempt(attempt: TtlRenewalAttempt): unknown {
  const {
    preflightJson,
    simulationResultJson,
    signedEnvelopeXdr,
    submissionResponseJson,
    postconditionJson,
    ledgerKeys,
    ...safe
  } = attempt;
  return {
    ...safe,
    ledgerKeyCount: ledgerKeys.length,
    preflightPersisted: preflightJson.length > 0,
    simulationResultPersisted: simulationResultJson !== null,
    signedEnvelopePersisted: signedEnvelopeXdr !== null,
    submissionResponsePersisted: submissionResponseJson !== null,
    postconditionPersisted: postconditionJson !== null,
  };
}

function option(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  if (!/^[A-Za-z0-9._:-]{8,96}$/.test(value)) throw new Error(`${name} has an invalid format`);
  return value;
}

async function main(): Promise<void> {
  const config = loadTtlConfig();
  const rootAttemptId = option("--attempt-id");
  const assuranceCrashAfter = option("--assurance-crash-after");
  if (assuranceCrashAfter) {
    if (config.runtime.environment !== "local") {
      throw new Error("--assurance-crash-after is forbidden outside LUCENT_ENV=local");
    }
    if (!isTtlRenewalCheckpoint(assuranceCrashAfter)) {
      throw new Error(`unknown TTL assurance checkpoint ${assuranceCrashAfter}`);
    }
  }
  if (config.runtime.submitEnabled && !rootAttemptId) {
    throw new Error(
      "submitted TTL renewal requires --attempt-id <stable-id>; reuse it after any restart",
    );
  }
  const rpcLimiters = new RpcLimiterRegistry(config.runtime.rpcLimiter);
  const rpcPool = new RpcPool(config.deployment.rpcUrls, config.runtime.rpcHeaders, {
    limiters: rpcLimiters,
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    failureThreshold: config.runtime.rpcFailureThreshold,
    cooldownMs: config.runtime.rpcCooldownMs,
  });
  const processLock = new ProcessLock(config.runtime.dataPath, randomUUID());
  let store: TtlSqliteStore | null = null;
  processLock.acquire();
  process.once("exit", () => processLock.release());
  try {
    store = new TtlSqliteStore(config.runtime.dataPath);
    store.initialize(config.deployment);
    const persistentInventory = createTtlPersistentInventoryRuntime(config, rpcPool, store);
    const auditor = new StellarTtlAuditor(
      config.deployment,
      rpcPool,
      config.runtime.thresholds,
      config.runtime.rpcBatchSize,
      undefined,
      persistentInventory,
    );
    const planner = new TtlRenewalPlanner(
      config.runtime.thresholds.renewalLedgers,
      config.runtime.targetLedgers,
      config.runtime.maxKeysPerTransaction,
      config.runtime.maxFootprintBytes,
    );
    let execution: TtlRenewalExecutionService | null = null;
    const outcomes: TtlRenewalExecutionOutcome[] = [];
    if (config.runtime.executionEnabled) {
      if (!config.runtime.signerPublicKey) throw new Error("TTL signer public key is unavailable");
      const signer = createTtlSigner(config.runtime);
      const executor = new StellarTtlRenewalExecutor({
        deployment: config.deployment,
        signer,
        sourcePublicKey: config.runtime.signerPublicKey,
        submitHeaders: config.runtime.submitRpcHeaders,
        feePolicy: {
          minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
          percentile: config.runtime.inclusionFeePercentile,
          multiplierBps: config.runtime.inclusionFeeMultiplierBps,
          flatIncrement: config.runtime.inclusionFeeFlatStroops,
          maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
        },
        transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
        submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
        resolutionRpcPool: rpcPool,
        resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
      });
      execution = new TtlRenewalExecutionService(config, auditor, executor, store);
      const recovered = await execution.recoverActive();
      if (recovered) {
        if (config.runtime.submitEnabled && recovered.state !== "Confirmed") {
          throw new Error(
            `TTL renewal attempt ${recovered.id} recovered in ${recovered.state}: ${recovered.errorMessage ?? "no error detail"}`,
          );
        }
        outcomes.push({ mode: "recovery", attempt: recovered, postcondition: null });
      }
    }

    const initialSnapshot = await auditor.audit();
    const initialPlan = planner.plan(initialSnapshot);
    if (!execution || initialPlan.batches.length === 0) {
      if (outcomes.length > 0) {
        process.stdout.write(
          `${json({
            mode: config.runtime.submitEnabled ? "executed" : "simulation-only",
            initialCandidateCount: 0,
            attempts: outcomes.map((outcome) => publicAttempt(outcome.attempt)),
          })}\n`,
        );
      } else {
        process.stdout.write(
          `${json({
            mode: "plan-only",
            executionEnabled: config.runtime.executionEnabled,
            productionReady: initialSnapshot.productionReady,
            persistentCoverage: initialSnapshot.persistentCoverage,
            blockers: initialSnapshot.blockers,
            plan: initialPlan,
          })}\n`,
        );
      }
      return;
    }
    const assuranceHooks = assuranceCrashAfter
      ? {
          afterDurableCheckpoint(checkpoint: TtlRenewalCheckpoint) {
            if (checkpoint !== assuranceCrashAfter) return;
            process.stderr.write(`TTL local assurance killing process after ${checkpoint}\n`);
            process.kill(process.pid, "SIGKILL");
          },
        }
      : {};
    const idRoot = rootAttemptId ?? randomUUID();
    const runBatch = async (batch: TtlRenewalBatch): Promise<void> => {
      const attemptId = `${idRoot}:${batch.fingerprint.slice(0, 16)}`;
      try {
        const outcome = await execution.run(batch, assuranceHooks, attemptId);
        const persistedSplit =
          outcome.attempt.state === "SimulationRejected" &&
          (outcome.attempt.errorClassification === "resource_limit_exceeded" ||
            outcome.attempt.errorClassification === "fee_cap_exceeded") &&
          batch.targets.length > 1;
        if (persistedSplit) {
          const children = planner.split(batch);
          await runBatch(children[0]);
          await runBatch(children[1]);
          return;
        }
        if (config.runtime.submitEnabled && outcome.attempt.state !== "Confirmed") {
          throw new Error(
            `TTL renewal attempt ${outcome.attempt.id} ended in ${outcome.attempt.state}: ${outcome.attempt.errorMessage ?? "no error detail"}`,
          );
        }
        outcomes.push(outcome);
      } catch (error) {
        const splittable =
          error instanceof TtlRenewalPreparationError &&
          (error.classification === "resource_limit_exceeded" ||
            error.classification === "fee_cap_exceeded") &&
          batch.targets.length > 1;
        if (!splittable) throw error;
        const children = planner.split(batch);
        await runBatch(children[0]);
        await runBatch(children[1]);
      }
    };
    for (const batch of initialPlan.batches) await runBatch(batch);
    const nonTerminalSuccess = outcomes.find(
      (outcome) => config.runtime.submitEnabled && outcome.attempt.state !== "Confirmed",
    );
    if (nonTerminalSuccess) {
      throw new Error(
        `TTL renewal attempt ${nonTerminalSuccess.attempt.id} ended in ${nonTerminalSuccess.attempt.state}`,
      );
    }
    process.stdout.write(
      `${json({
        mode: config.runtime.submitEnabled ? "executed" : "simulation-only",
        initialCandidateCount: initialPlan.candidateCount,
        attempts: outcomes.map((outcome) => publicAttempt(outcome.attempt)),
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
    `TTL one-shot failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
