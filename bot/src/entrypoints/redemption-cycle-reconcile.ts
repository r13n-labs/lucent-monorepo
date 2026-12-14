import { randomUUID } from "node:crypto";

import { Networks } from "@stellar/stellar-sdk";

import { loadRedemptionConfig } from "../redemption/config/schema.js";
import { RedemptionCycleRecoveryService } from "../redemption/services/cycle-recovery-service.js";
import { StellarAquariusSwapExecutor } from "../redemption/stellar/aquarius-swap-executor.js";
import { StellarRedemptionExecutor } from "../redemption/stellar/redemption-executor.js";
import { StellarTransactionAuditor } from "../redemption/stellar/transaction-auditor.js";
import { RedemptionSqliteStore } from "../redemption/storage/sqlite-store.js";
import { prettyJson as json } from "../shared/serialization/json.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

function option(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function options(name: string): string[] {
  return process.argv.flatMap((value, index) => {
    if (value !== name) return [];
    const supplied = process.argv[index + 1];
    if (!supplied || supplied.startsWith("--")) throw new Error(`${name} requires a value`);
    return [supplied];
  });
}

async function main(): Promise<void> {
  const cycleId = option("--cycle");
  const operatorId = option("--operator");
  const note = option("--note");
  const list = process.argv.includes("--list");
  const persist = process.argv.includes("--apply");
  const neutralize = process.argv.includes("--neutralize");
  const checkpointReconciliationId = option("--checkpoint");
  const externalTransactionHashes = options("--external-tx");
  if (!cycleId || (!list && (!operatorId || !note))) {
    throw new Error(
      "usage: --cycle <id> [--list | --operator <id> --note <20+ character explanation> [--apply] [--neutralize --checkpoint <id> --external-tx <hash> ...]]",
    );
  }
  if (list && (persist || neutralize))
    throw new Error("--list cannot be combined with write modes");
  if (neutralize && (!checkpointReconciliationId || externalTransactionHashes.length === 0)) {
    throw new Error("--neutralize requires --checkpoint and at least one --external-tx");
  }
  if (!neutralize && (checkpointReconciliationId || externalTransactionHashes.length > 0)) {
    throw new Error("--checkpoint and --external-tx are valid only with --neutralize");
  }
  const config = loadRedemptionConfig();
  if (config.deployment.networkPassphrase === Networks.PUBLIC) {
    throw new Error("mainnet cycle reconciliation is disabled during Phase 6A");
  }
  const aquarius = config.runtime.aquarius;
  if (config.runtime.fundingMode !== "aquarius" || !aquarius) {
    throw new Error("cycle reconciliation requires REDEMPTION_FUNDING_MODE=aquarius");
  }
  const feePolicy = {
    minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
    percentile: config.runtime.inclusionFeePercentile,
    multiplierBps: config.runtime.inclusionFeeMultiplierBps,
    flatIncrement: config.runtime.inclusionFeeFlatStroops,
    maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
  };
  const rpcLimiters = new RpcLimiterRegistry(config.runtime.rpcLimiter);
  const rpcPool = new RpcPool(config.deployment.rpcUrls, config.runtime.rpcHeaders, {
    limiters: rpcLimiters,
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    failureThreshold: config.runtime.rpcFailureThreshold,
    cooldownMs: config.runtime.rpcCooldownMs,
  });
  const swapExecutor = new StellarAquariusSwapExecutor({
    deployment: config.deployment,
    aquarius,
    signer: null,
    sourcePublicKey: config.runtime.viewerPublicKey,
    submitHeaders: config.runtime.submitRpcHeaders,
    feePolicy,
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
    resolutionRpcPool: rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
  });
  const redemptionExecutor = new StellarRedemptionExecutor({
    deployment: config.deployment,
    signer: null,
    sourcePublicKey: config.runtime.viewerPublicKey,
    submitHeaders: config.runtime.submitRpcHeaders,
    feePolicy,
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    authLedgerTtl: config.runtime.authLedgerTtl,
    submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
    resolutionRpcPool: rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
  });
  const auditor = new StellarTransactionAuditor({
    rpcHeaders: config.runtime.rpcHeaders,
    networkPassphrase: config.deployment.networkPassphrase,
    rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
    rpcTimeoutMs: config.runtime.rpcTimeoutMs,
  });
  const lock = new ProcessLock(config.runtime.dataPath, randomUUID());
  let store: RedemptionSqliteStore | null = null;
  try {
    lock.acquire();
    store = new RedemptionSqliteStore(config.runtime.dataPath);
    store.verifyIntegrity();
    if (list) {
      process.stdout.write(`${json(store.listCycleReconciliations(cycleId))}\n`);
      return;
    }
    const service = new RedemptionCycleRecoveryService(
      config,
      swapExecutor,
      redemptionExecutor,
      auditor,
      store,
    );
    const result = neutralize
      ? await service.neutralize({
          cycleId,
          checkpointReconciliationId: checkpointReconciliationId ?? "",
          externalTransactionHashes,
          operatorId: operatorId ?? "",
          note: note ?? "",
          persist,
        })
      : await service.inspect({
          cycleId,
          operatorId: operatorId ?? "",
          note: note ?? "",
          persist,
        });
    process.stdout.write(`${json(result)}\n`);
    if (!persist) {
      process.stderr.write(
        neutralize
          ? "dry-run only: rerun with --apply to append only a verified-neutralized release\n"
          : "dry-run only: rerun with --apply to append the audit and release only a verified-closed exposure\n",
      );
    }
  } finally {
    try {
      store?.close();
    } finally {
      lock.release();
    }
  }
}

void main().catch((error) => {
  process.stderr.write(
    `redemption cycle reconciliation failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
