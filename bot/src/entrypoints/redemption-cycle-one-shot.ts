import { randomUUID } from "node:crypto";

import { loadRedemptionConfig } from "../redemption/config/schema.js";
import type { RedemptionCycle } from "../redemption/domain/cycle.js";
import { RedemptionCycleService } from "../redemption/services/cycle-service.js";
import type { CycleRedemptionRunner } from "../redemption/services/cycle-service.js";
import { RedemptionExecutionService } from "../redemption/services/execution-service.js";
import { SwapExecutionService } from "../redemption/services/swap-execution-service.js";
import { StellarAquariusSwapExecutor } from "../redemption/stellar/aquarius-swap-executor.js";
import { StellarRedemptionExecutor } from "../redemption/stellar/redemption-executor.js";
import { StellarRedemptionReader } from "../redemption/stellar/redemption-reader.js";
import { createRedemptionSigner } from "../redemption/stellar/redemption-signer-factory.js";
import { RedemptionSqliteStore } from "../redemption/storage/sqlite-store.js";
import { redemptionNetworkFingerprint } from "../shared/domain/network-identity.js";
import { prettyJson as json } from "../shared/serialization/json.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

function publicCycle(cycle: RedemptionCycle): unknown {
  const sanitizeQuote = (quote: RedemptionCycle["plan"]["buyQuote"] | null) =>
    quote ? { ...quote, swapChainXdr: quote.swapChainXdr ? "[persisted]" : null } : null;
  return {
    ...cycle,
    plan: {
      ...cycle.plan,
      buyQuote: sanitizeQuote(cycle.plan.buyQuote),
      initialSellQuote: sanitizeQuote(cycle.plan.initialSellQuote),
      activeSellQuote: sanitizeQuote(cycle.plan.activeSellQuote),
    },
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
  const cycleId = option("--cycle-id");
  const aquarius = config.runtime.aquarius;
  if (config.runtime.fundingMode !== "aquarius" || !aquarius) {
    throw new Error("full-cycle one-shot requires REDEMPTION_FUNDING_MODE=aquarius");
  }
  if (config.runtime.submitEnabled && !config.runtime.cycleExecutionEnabled) {
    throw new Error("full-cycle submission requires REDEMPTION_CYCLE_EXECUTION_ENABLED=true");
  }
  if (config.runtime.submitEnabled && !cycleId) {
    throw new Error(
      "submitted cycle one-shot requires --cycle-id <stable-id>; reuse it after any restart",
    );
  }
  const signer = createRedemptionSigner(config.runtime);
  if (config.runtime.cycleExecutionEnabled && !signer) {
    throw new Error("full-cycle execution requires a dedicated redemption signer");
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
  const feePolicy = {
    minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
    percentile: config.runtime.inclusionFeePercentile,
    multiplierBps: config.runtime.inclusionFeeMultiplierBps,
    flatIncrement: config.runtime.inclusionFeeFlatStroops,
    maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
  };
  const swapExecutor = new StellarAquariusSwapExecutor({
    deployment: config.deployment,
    aquarius,
    signer,
    ...(signer ? {} : { sourcePublicKey: config.runtime.viewerPublicKey }),
    submitHeaders: config.runtime.submitRpcHeaders,
    feePolicy,
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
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
    let redemptionExecution: CycleRedemptionRunner;
    if (signer) {
      const redemptionExecutor = new StellarRedemptionExecutor({
        deployment: config.deployment,
        signer,
        submitHeaders: config.runtime.submitRpcHeaders,
        feePolicy,
        transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
        authLedgerTtl: config.runtime.authLedgerTtl,
        submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
        resolutionRpcPool: rpcPool,
        resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
      });
      redemptionExecution = new RedemptionExecutionService(
        config,
        reader,
        redemptionExecutor,
        store,
      );
    } else {
      const networkFingerprint = redemptionNetworkFingerprint(config.deployment);
      redemptionExecution = {
        networkFingerprint,
        sourceAccount: config.runtime.viewerPublicKey,
        run: async () => {
          throw new Error("simulation-only planner cannot execute redemption");
        },
      };
    }
    const swapExecution = new SwapExecutionService(
      redemptionExecution.networkFingerprint,
      swapExecutor,
      store,
      {
        submitEnabled: config.runtime.submitEnabled && config.runtime.cycleExecutionEnabled,
        maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
        transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
        confirmationPollMs: config.runtime.confirmationPollMs,
      },
    );
    const cycles = new RedemptionCycleService(
      config,
      reader,
      swapExecutor,
      swapExecution,
      redemptionExecution,
      store,
    );
    const cycle = await cycles.run({
      submitEnabled: config.runtime.submitEnabled && config.runtime.cycleExecutionEnabled,
      onEvent: (event) => process.stderr.write(`${json(event)}\n`),
      ...(cycleId ? { cycleId } : {}),
    });
    if (config.runtime.cycleExecutionEnabled && cycle.state !== "Confirmed") {
      throw new Error(`full redemption cycle ended in ${cycle.state}`);
    }
    process.stdout.write(
      `${json({
        mode: config.runtime.cycleExecutionEnabled ? "executed" : "simulation-only",
        cycle: publicCycle(cycle),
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
    `redemption cycle one-shot failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
