import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { loadAtomicConfig } from "../redemption/config/atomic.js";
import { loadRedemptionConfig } from "../redemption/config/schema.js";
import { RedemptionCompatibilityError } from "../redemption/ports/redemption-executor.js";
import { AtomicRedemptionWorker } from "../redemption/services/atomic-worker.js";
import {
  RedemptionCyclePlanner,
  RedemptionCyclePolicyError,
} from "../redemption/services/cycle-planner.js";
import { redemptionExecutionBlockers } from "../redemption/services/readiness.js";
import { StellarAquariusSwapExecutor } from "../redemption/stellar/aquarius-swap-executor.js";
import { AtomicExecutor } from "../redemption/stellar/atomic-executor.js";
import { StellarRedemptionExecutor } from "../redemption/stellar/redemption-executor.js";
import { StellarRedemptionReader } from "../redemption/stellar/redemption-reader.js";
import { createRedemptionSigner } from "../redemption/stellar/redemption-signer-factory.js";
import { type AtomicAttempt, AtomicStore, atomicJson } from "../redemption/storage/atomic-store.js";
import { networkFingerprint } from "../shared/domain/network-identity.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

function log(event: string, data: unknown): void {
  process.stdout.write(`${atomicJson({ timestamp: new Date().toISOString(), event, data })}\n`);
}
function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const config = loadRedemptionConfig();
  const watch = process.argv.includes("--watch");
  const reconcileOnly = process.argv.includes("--reconcile");
  if (process.argv.slice(2).some((arg) => !["--watch", "--reconcile"].includes(arg)))
    throw new Error("supported flags: --watch or --reconcile");
  if (watch && reconcileOnly) throw new Error("choose --watch or --reconcile");
  const atomic = loadAtomicConfig(config);
  const aquarius = config.runtime.aquarius;
  if (config.runtime.fundingMode !== "aquarius" || !aquarius?.sizing)
    throw new Error("atomic mode requires Aquarius automatic sizing");
  const sizing = aquarius.sizing;
  if (watch && !config.runtime.automationEnabled)
    throw new Error("--watch requires REDEMPTION_AUTOMATION_ENABLED=true");
  if (config.runtime.submitEnabled && config.runtime.requireApproval)
    throw new Error(
      "atomic CLI execution requires an explicit launch with REDEMPTION_REQUIRE_APPROVAL=false",
    );
  const signer = createRedemptionSigner(config.runtime);
  if (config.runtime.submitEnabled && !signer)
    throw new Error("atomic execution signer is unavailable");
  const rpcLimiters = new RpcLimiterRegistry(config.runtime.rpcLimiter);
  const rpcPool = new RpcPool(config.deployment.rpcUrls, config.runtime.rpcHeaders, {
    limiters: rpcLimiters,
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    failureThreshold: config.runtime.rpcFailureThreshold,
    cooldownMs: config.runtime.rpcCooldownMs,
  });
  // The pinned submit endpoint's one transport (limiter, gate, counters) for every client that sends
  // through it: the atomic executor, the swap executor and the protocol verifier.
  const submitRpcPool = new RpcPool(
    [config.deployment.submitRpcUrl],
    config.runtime.submitRpcHeaders,
    {
      limiters: rpcLimiters,
      requestTimeoutMs: config.runtime.submitRpcTimeoutMs,
      failureThreshold: config.runtime.rpcFailureThreshold,
      cooldownMs: config.runtime.rpcCooldownMs,
    },
  );
  const fees = {
    minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
    percentile: config.runtime.inclusionFeePercentile,
    multiplierBps: config.runtime.inclusionFeeMultiplierBps,
    flatIncrement: config.runtime.inclusionFeeFlatStroops,
    maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
  };
  const executor = new AtomicExecutor(config, atomic, signer, rpcPool, fees, submitRpcPool);
  const swap = new StellarAquariusSwapExecutor({
    deployment: config.deployment,
    aquarius,
    signer,
    sourcePublicKey: executor.source,
    inventoryAddress: atomic.contractId,
    submitHeaders: config.runtime.submitRpcHeaders,
    feePolicy: fees,
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
    resolutionRpcPool: rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
    submitRpcPool,
  });
  const reader = new StellarRedemptionReader(
    config.deployment,
    executor.source,
    rpcPool,
    config.runtime.rpcHeaders,
  );
  const protocolVerifier = new StellarRedemptionExecutor({
    deployment: config.deployment,
    signer,
    sourcePublicKey: executor.source,
    submitHeaders: config.runtime.submitRpcHeaders,
    feePolicy: fees,
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    authLedgerTtl: config.runtime.authLedgerTtl,
    submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
    resolutionRpcPool: rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
    submitRpcPool,
  });
  const scope = networkFingerprint(
    `${config.deployment.networkPassphrase}:${atomic.contractId}:${executor.source}`,
  );
  const path = resolve(required("REDEMPTION_ATOMIC_DATA_PATH"));
  if (path === config.runtime.dataPath)
    throw new Error("atomic and legacy journals must use different paths");
  const lock = new ProcessLock(path, randomUUID());
  let store: AtomicStore | null = null;
  const abort = new AbortController();
  const stop = (): void => abort.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    lock.acquire();
    store = new AtomicStore(path, scope);
    const journal = store;
    const planner = new RedemptionCyclePlanner(config, reader, swap, {
      transactionCount: 1,
      spentSince: (since) => journal.spentSince(since),
    });
    const exportResult = (attempt: AtomicAttempt, state: string): void => {
      const stored = journal.get(attempt.hash);
      const result = stored?.resultJson
        ? (JSON.parse(stored.resultJson) as Record<string, unknown>)
        : null;
      log(`atomic_${state}`, {
        transactionHash: attempt.hash,
        executor: atomic.contractId,
        nonce: attempt.nonce,
        receipt: result?.receipt ?? null,
        ledger: result?.ledger ?? null,
        actualFeeStroops: result?.actualFeeStroops ?? null,
      });
      if (result && process.env.REDEMPTION_ATOMIC_EVIDENCE_PATH) {
        const output = `${resolve(process.env.REDEMPTION_ATOMIC_EVIDENCE_PATH)}.${attempt.hash}.json`;
        mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
        writeFileSync(
          output,
          `${atomicJson({ state, transactionHash: attempt.hash, executor: atomic.contractId, wasmHash: atomic.wasmHash, source: executor.source, plan: JSON.parse(attempt.planJson), ...result })}\n`,
          { mode: 0o600 },
        );
      }
    };
    log("atomic_started", {
      contract: atomic.contractId,
      operator: executor.source,
      mode: reconcileOnly ? "reconcile" : config.runtime.submitEnabled ? "execute" : "simulate",
      watch,
      journal: path,
    });
    const worker = new AtomicRedemptionWorker(
      executor,
      planner,
      journal,
      {
        contractId: atomic.contractId,
        submitEnabled: config.runtime.submitEnabled,
        reconcileOnly,
        watch,
        pollIntervalMs: config.runtime.pollIntervalMs,
        policyRetryMs: config.runtime.policyRetryMs,
        cooldownMs: config.runtime.cooldownMs,
        confirmationPollMs: config.runtime.confirmationPollMs,
      },
      {
        onEvent: log,
        onTerminal: exportResult,
        verifyProtocol: async () => {
          const snapshot = await reader.readSnapshot(sizing.minimumAmount);
          if (
            !snapshot.registryVersionSupported ||
            !snapshot.starUsdMatchesDeployment ||
            !snapshot.topologyMatchesDeployment ||
            snapshot.branches.some((branch) => !branch.registeredBranchMatchesDeployment)
          ) {
            throw new RedemptionCompatibilityError("protocol version, assets or topology changed");
          }
          const blockers = redemptionExecutionBlockers(snapshot, config.runtime.maximumFee);
          if (blockers.length)
            throw new RedemptionCyclePolicyError("protocol is not ready for redemption", blockers);
          await protocolVerifier.verifyDeployment(snapshot);
        },
        onSimulation: (prepared, plan) => {
          const evidence = {
            executor: atomic.contractId,
            wasmHash: atomic.wasmHash,
            network: config.deployment.networkName,
            source: executor.source,
            plan,
            projectedReceipt: prepared.receipt,
            simulationLedger: prepared.simulationLedger,
            feeCapStroops: prepared.transaction.fee,
            transactionCount: 1,
          };
          log("atomic_simulated", evidence);
          if (process.env.REDEMPTION_ATOMIC_EVIDENCE_PATH) {
            const output = resolve(process.env.REDEMPTION_ATOMIC_EVIDENCE_PATH);
            mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
            writeFileSync(output, `${atomicJson(evidence)}\n`, { mode: 0o600 });
          }
        },
      },
    );
    await worker.run(abort.signal);
  } finally {
    store?.close();
    lock.release();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

main().catch((error) => {
  process.stderr.write(
    `${atomicJson({ event: "atomic_stopped", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exitCode = 1;
});
