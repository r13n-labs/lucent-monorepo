import { randomUUID } from "node:crypto";

import { prettyJson as json } from "../shared/serialization/json.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";
import { loadTtlConfig } from "../ttl/config/schema.js";
import { TtlRestorationPlanner } from "../ttl/domain/restoration-plan.js";
import { createTtlPersistentInventoryRuntime } from "../ttl/services/persistent-inventory-runtime.js";
import { StellarTtlRestorationPlanner } from "../ttl/stellar/restoration-planner.js";
import { StellarTtlAuditor } from "../ttl/stellar/ttl-auditor.js";
import { TtlSqliteStore } from "../ttl/storage/sqlite-store.js";

type Arguments = {
  sourceAccount: string;
  targetIds: string[];
};

function parseArguments(values: readonly string[]): Arguments {
  let sourceAccount: string | null = null;
  const targetIds: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const option = values[index];
    if (option !== "--source-account" && option !== "--target-id") {
      throw new Error(`unknown TTL restoration option ${option ?? ""}`);
    }
    const value = values[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
    if (option === "--source-account") {
      if (sourceAccount !== null) throw new Error("--source-account may be provided only once");
      sourceAccount = value;
    } else {
      targetIds.push(value);
    }
    index += 1;
  }
  if (!sourceAccount) throw new Error("TTL restoration planning requires --source-account");
  if (targetIds.length === 0) {
    throw new Error("TTL restoration planning requires at least one --target-id");
  }
  return { sourceAccount, targetIds };
}

async function main(): Promise<void> {
  const config = loadTtlConfig();
  if (config.runtime.executionEnabled || config.runtime.submitEnabled) {
    throw new Error("TTL restoration planning requires execution and submission to be disabled");
  }
  const args = parseArguments(process.argv.slice(2));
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
    const fullAuditor = new StellarTtlAuditor(
      config.deployment,
      rpcPool,
      config.runtime.thresholds,
      config.runtime.rpcBatchSize,
      undefined,
      persistentInventory,
    );
    let persistentAuditAvailable = true;
    const snapshot = await fullAuditor.audit().catch(async () => {
      persistentAuditAvailable = false;
      return new StellarTtlAuditor(
        config.deployment,
        rpcPool,
        config.runtime.thresholds,
        config.runtime.rpcBatchSize,
      ).audit();
    });
    const plan = new TtlRestorationPlanner(
      config.runtime.maxKeysPerTransaction,
      config.runtime.maxFootprintBytes,
    ).plan(snapshot, args.targetIds);
    const prepared = await rpcPool.withEndpoint("TTL restoration simulation", (endpoint) =>
      new StellarTtlRestorationPlanner(config.deployment, endpoint.server, args.sourceAccount, {
        feePolicy: {
          minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
          percentile: config.runtime.inclusionFeePercentile,
          multiplierBps: config.runtime.inclusionFeeMultiplierBps,
          flatIncrement: config.runtime.inclusionFeeFlatStroops,
          maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
        },
        transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
        maxKeysPerTransaction: config.runtime.maxKeysPerTransaction,
        maxFootprintBytes: config.runtime.maxFootprintBytes,
      }).prepare(plan),
    );
    process.stdout.write(
      `${json({
        ...prepared,
        observedAt: plan.observedAt,
        auditLedger: plan.latestLedger,
        persistentAuditAvailable,
        warning:
          "This artifact is a simulation summary only. The command cannot sign or submit restoration transactions.",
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
    `TTL restoration planning failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
