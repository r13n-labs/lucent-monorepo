import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import Fastify from "fastify";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import { BranchWorker } from "../src/liquidation/services/branch-worker.js";
import { Reconciler } from "../src/liquidation/services/reconciler.js";
import { approvedCompatibilityFingerprint } from "../src/liquidation/stellar/compatibility.js";
import { StellarEventSource } from "../src/liquidation/stellar/event-source.js";
import { StellarLiquidationExecutor } from "../src/liquidation/stellar/liquidation-executor.js";
import { StellarLucentReader } from "../src/liquidation/stellar/lucent-reader.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import { RedemptionDependencyMonitor } from "../src/redemption/services/dependency-monitor.js";
import { RedemptionMonitor } from "../src/redemption/services/monitor.js";
import { StellarRedemptionReader } from "../src/redemption/stellar/redemption-reader.js";
import { redemptionCompatibility } from "../src/redemption/stellar/supported-deployments.js";
import { AlertManager, NullAlertSink } from "../src/shared/observability/alert-manager.js";
import type { RpcRequestMetrics } from "../src/shared/observability/rpc-request-metrics.js";
import { RpcLimiterRegistry } from "../src/shared/stellar/rpc-limiter.js";
import { RpcPool, type RpcPoolOptions } from "../src/shared/stellar/rpc-pool.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import { buildStaticTtlInventory } from "../src/ttl/domain/static-inventory.js";
import { TtlMetrics } from "../src/ttl/observability/metrics.js";
import { TtlAuditService } from "../src/ttl/services/audit-service.js";
import { TtlDependencyMonitor } from "../src/ttl/services/dependency-monitor.js";
import { createTtlPersistentInventoryRuntime } from "../src/ttl/services/persistent-inventory-runtime.js";
import { StellarTtlAuditor } from "../src/ttl/stellar/ttl-auditor.js";
import { TtlSqliteStore } from "../src/ttl/storage/sqlite-store.js";
import { FakeSorobanRpc } from "./fake-soroban-rpc.js";
import {
  LENS_CONTRACT_ID,
  LENS_WASM_HASH,
  installLens,
  type LiquidationViewValues,
  type RedemptionViewValues,
  liquidationView,
  matchingLiquidationValues,
  redemptionView,
} from "./lens-fixtures.js";
import {
  MAINNET_PASSPHRASE,
  installBranchWorld,
  installRegistryWorld,
  mainnetEnv,
} from "./rpc-budget-harness.js";

export type CycleMeasurement = {
  /** What one cycle of this loop is, in the keeper's own terms. */
  name: string;
  /** How often the keeper runs it in its mainnet-like configuration. */
  intervalMs: number;
  /** JSON-RPC requests of one steady-state cycle, by method. */
  counts: Record<string, number>;
  /** The `getLedgerEntries` calls split into `getAccount` and the rest. */
  detail: Record<string, number>;
  bytes: Record<string, number>;
};

export type KeeperMeasurement = {
  keeper: string;
  cycles: CycleMeasurement[];
  /** The keeper's configured limiter rate (requests started per second); 0 or absent: unpaced. */
  requestsPerSecond?: number;
};

/**
 * The least time a cycle of `requests` requests takes when the limiter starts one every
 * 1/`requestsPerSecond` seconds: the last request starts that long after the first, before its own
 * answer time. A cycle that is not issued all at once only takes longer.
 */
export function pacedSeconds(requests: number, requestsPerSecond: number): number {
  return requestsPerSecond > 0 ? Math.max(0, requests - 1) / requestsPerSecond : 0;
}

const noopLogger = { info() {}, warn() {}, error() {} };
const HOUR_MS = 3_600_000;
/** Mainnet closes a ledger about every 5 to 6 seconds; the tables assume 5.5 s. */
const LEDGER_CLOSE_MS = 5_500;

/**
 * The interval at which a poll every `pollMs` finds a new ledger, and the interval at which it
 * finds none (a ledger closes once per `LEDGER_CLOSE_MS`).
 */
export function tickIntervals(pollMs: number): { newLedgerMs: number; unchangedMs: number } {
  if (pollMs >= LEDGER_CLOSE_MS) {
    return { newLedgerMs: pollMs, unchangedMs: Number.POSITIVE_INFINITY };
  }
  return { newLedgerMs: LEDGER_CLOSE_MS, unchangedMs: 1 / (1 / pollMs - 1 / LEDGER_CLOSE_MS) };
}

export function perHour(cycles: readonly CycleMeasurement[]): Record<string, number> {
  const total: Record<string, number> = {};
  for (const cycle of cycles) {
    for (const [method, count] of Object.entries(cycle.counts)) {
      total[method] = (total[method] ?? 0) + (count * HOUR_MS) / cycle.intervalMs;
    }
  }
  return total;
}

export function perHourBytes(cycles: readonly CycleMeasurement[]): number {
  return cycles.reduce(
    (sum, cycle) =>
      sum + (Object.values(cycle.bytes).reduce((a, b) => a + b, 0) * HOUR_MS) / cycle.intervalMs,
    0,
  );
}

export async function withFake<T>(
  run: (fake: FakeSorobanRpc, directory: string) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "rpc-budget-"));
  const fake = new FakeSorobanRpc(MAINNET_PASSPHRASE);
  await fake.start();
  try {
    return await run(fake, directory);
  } finally {
    await fake.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function cycle(
  fake: FakeSorobanRpc,
  name: string,
  intervalMs: number,
  run: () => Promise<void>,
): Promise<CycleMeasurement> {
  fake.reset();
  await run();
  return {
    name,
    intervalMs,
    counts: fake.counts(),
    detail: fake.counts(true),
    bytes: fake.bytes(),
  };
}

export type RigOptions = {
  overrides?: Record<string, string>;
  /** Redemption: also probe the pinned submit endpoint, as an execution-enabled keeper does. */
  submitPool?: boolean;
  /** Extra `RpcPool` options, for example a throttle or a clock. */
  pool?: Omit<RpcPoolOptions, "observer">;
  /**
   * Read monitoring state through a deployed lens (its views answer with the same values as the
   * individual handlers), driven by `lensClock` so a cross-check can be made due on demand.
   */
  lens?: boolean;
  /**
   * Pace the keeper's requests with the limiter its own configuration describes (the example env
   * file's values plus `overrides`), as the entrypoint does. Off by default so the request-budget
   * measurements stay about request counts.
   */
  limiter?: boolean;
};

/** The limiter an entrypoint builds from a keeper's runtime config, with its metrics observer. */
function rigLimiters(
  options: RigOptions,
  config: { runtime: { rpcLimiter: ConstructorParameters<typeof RpcLimiterRegistry>[0] } },
  metrics: { rpcRequests: RpcRequestMetrics },
): RpcLimiterRegistry | null {
  if (!options.limiter) return null;
  const limiters = new RpcLimiterRegistry(
    config.runtime.rpcLimiter,
    metrics.rpcRequests.limiterObserver(),
  );
  metrics.rpcRequests.observeLimiters(limiters);
  return limiters;
}

/** The lens's time source in a measurement: advanced by hand, never by the wall clock. */
export type LensClock = { now: number; read: () => number };

function lensClock(): LensClock {
  const clock: LensClock = { now: Date.now(), read: () => clock.now };
  return clock;
}

const LENS_ENV = {
  LUCENT_LENS_CONTRACT_ID: LENS_CONTRACT_ID,
  LUCENT_LENS_WASM_HASH: LENS_WASM_HASH,
};

export type RedemptionRig = {
  config: ReturnType<typeof loadRedemptionConfig>;
  metrics: RedemptionMetrics;
  pool: RpcPool;
  limiters: RpcLimiterRegistry | null;
  reader: StellarRedemptionReader;
  monitor: RedemptionMonitor;
  dependencies: RedemptionDependencyMonitor;
  clock: LensClock;
  /** What an honest lens says for a quote of `requestedDebt` at the current ledger. */
  lensValues: (requestedDebt: bigint) => RedemptionViewValues;
};

/** The redemption keeper's read stack, wired as `redemption-main` wires it, on a fake RPC. */
export function redemptionRig(
  fake: FakeSorobanRpc,
  directory: string,
  options: RigOptions = {},
): RedemptionRig {
  const config = loadRedemptionConfig(
    mainnetEnv("mainnet-redemption.env.example", join(directory, "r.sqlite"), {
      ...(options.lens ? LENS_ENV : {}),
      ...options.overrides,
    }),
  );
  const branch = config.deployment.branches[0];
  if (!branch) throw new Error("mainnet manifest has no branch");
  const price = 1_000_000_000_000_000n;
  installBranchWorld(fake, branch.contracts, {
    troveId: 1,
    price,
    liveNow: BigInt(Math.floor(Date.now() / 1000)),
  });
  installRegistryWorld(
    fake,
    config.deployment.collateralRegistry,
    config.deployment.starUsd.sac,
    branch.collateralSac,
    branch.contracts,
    redemptionCompatibility(config.deployment.sourceCommit).registryVersion,
  );
  const metrics = new RedemptionMetrics(config.runtime.environment, config.runtime.maximumFee);
  const limiters = rigLimiters(options, config, metrics);
  const pool = new RpcPool([fake.url], config.runtime.rpcHeaders, {
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    ...options.pool,
    ...(limiters ? { limiters } : {}),
    observer: metrics.rpcRequests.observer("read"),
  });
  const clock = lensClock();
  const registryVersion = redemptionCompatibility(config.deployment.sourceCommit).registryVersion;
  const lensValues = (requested: bigint): RedemptionViewValues => {
    const unbacked = 1_000_0000000n;
    return {
      ledgerSequence: fake.ledger,
      registryVersion,
      starUsd: config.deployment.starUsd.sac,
      tokens: [branch.collateralSac],
      baseRate: 5_000_000_000_000n,
      decayedBaseRate: 5_000_000_000_000n,
      iterationLimit: 200,
      allocatedDebt: requested < unbacked ? requested : unbacked,
      branch: {
        token: branch.collateralSac,
        registered: {
          token: branch.collateralSac,
          branchManager: branch.contracts.branchManager,
          troveManager: branch.contracts.troveManager,
          activePool: branch.contracts.activePool,
          borrowerOperations: branch.contracts.borrowerOperations,
          stabilityPool: branch.contracts.stabilityPool,
          troveNft: branch.contracts.troveNft,
        },
        active: true,
        price,
        totalDebt: 1_000_0000000n,
        unbackedDebt: unbacked,
        feeFloor: 500_000_000_000n,
        redeemable: true,
        troves: [
          {
            id: 1,
            collateral: 50_000_0000000n,
            debt: 1_000_0000000n,
            rate: 50_000_000_000_000n,
            status: "Active",
          },
        ],
        walkEnd: "Complete",
        ratePreview: 5_500_000_000_000n,
      },
    };
  };
  if (options.lens) {
    installLens(fake);
    fake.setHandler(LENS_CONTRACT_ID, "redemption_view", (args) => {
      const requested = scValToNative(args[2] ?? xdr.ScVal.scvVoid());
      if (typeof requested !== "bigint") throw new Error("lens fake: bad requested debt");
      return redemptionView(lensValues(requested));
    });
  }
  const reader = new StellarRedemptionReader(
    config.deployment,
    config.runtime.viewerPublicKey,
    pool,
    config.runtime.rpcHeaders,
    config.runtime.lens
      ? { config: config.runtime.lens, observer: metrics.lens, clock: clock.read }
      : null,
  );
  const monitor = new RedemptionMonitor(
    reader,
    config.runtime.aquarius?.sizing?.minimumAmount ?? config.runtime.amount,
    config.runtime.pollIntervalMs,
    metrics,
    noopLogger,
    Math.floor(config.runtime.maxSnapshotAgeMs / 2),
  );
  const alerts = new AlertManager(new NullAlertSink(), Fastify({ logger: false }).log, 60_000);
  const submitRpcPool = options.submitPool
    ? new RpcPool([fake.url], config.runtime.submitRpcHeaders, {
        requestTimeoutMs: config.runtime.submitRpcTimeoutMs,
        ...(limiters ? { limiters } : {}),
        observer: metrics.rpcRequests.observer("submit"),
        trackTransportHealth: true,
      })
    : null;
  const dependencies = new RedemptionDependencyMonitor({
    readRpcPool: pool,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    metrics,
    alerts,
    intervalMs: config.runtime.dependencyPollIntervalMs,
    recoveryRisk: () => ({ unresolvedRecords: 0, exposureLatched: false }),
    logger: noopLogger,
  });
  return { config, metrics, pool, limiters, reader, monitor, dependencies, clock, lensValues };
}

export async function measureRedemption(
  overrides: Record<string, string> = {},
  submitPool = false,
  lens = false,
): Promise<KeeperMeasurement> {
  return withFake(async (fake, directory) => {
    const { config, monitor, dependencies, clock } = redemptionRig(fake, directory, {
      overrides,
      submitPool,
      lens,
    });
    await monitor.refresh();
    if (monitor.status().lastError) throw new Error(monitor.status().lastError ?? "refresh failed");
    const ticks = tickIntervals(config.runtime.pollIntervalMs);
    // With a lens the first read above was the cross-check that earns trust; the cycle measured
    // next is a steady-state one.
    const cycles = [
      await cycle(fake, "quote snapshot, new ledger", ticks.newLedgerMs, async () => {
        fake.advanceLedger();
        clock.now += ticks.newLedgerMs;
        await monitor.refresh();
      }),
    ];
    if (config.runtime.lens) {
      cycles.push(
        await cycle(
          fake,
          "quote snapshot, lens cross-check",
          config.runtime.lens.crossCheckIntervalMs,
          async () => {
            fake.advanceLedger();
            clock.now += config.runtime.lens?.crossCheckIntervalMs ?? 0;
            await monitor.refresh();
          },
        ),
      );
    }
    if (Number.isFinite(ticks.unchangedMs)) {
      cycles.push(
        await cycle(fake, "refresh, ledger unchanged", ticks.unchangedMs, () => monitor.refresh()),
      );
    }
    cycles.push(
      await cycle(fake, "dependency poll", config.runtime.dependencyPollIntervalMs, () =>
        dependencies.poll(),
      ),
    );
    return {
      keeper: lens ? "redemption (lens on)" : "redemption",
      cycles,
      requestsPerSecond: config.runtime.rpcLimiter.requestsPerSecond,
    };
  });
}

export type LiquidationRig = {
  config: ReturnType<typeof loadConfig>;
  metrics: BotMetrics;
  pool: RpcPool;
  limiters: RpcLimiterRegistry | null;
  store: SqliteStore;
  reader: StellarLucentReader;
  worker: BranchWorker;
  clock: LensClock;
  /** What an honest lens says now: the values the individual handlers return, at the current ledger. */
  lensValues: () => LiquidationViewValues;
};

/** The liquidation keeper's branch worker, wired as `liquidation-main` wires it, on a fake RPC. */
export function liquidationRig(
  fake: FakeSorobanRpc,
  directory: string,
  options: RigOptions = {},
): LiquidationRig {
  const config = loadConfig(
    mainnetEnv("mainnet-liquidation.env.example", join(directory, "l.sqlite"), {
      ...(options.lens ? LENS_ENV : {}),
      ...options.overrides,
    }),
  );
  const branch = config.deployment.branches[0];
  if (!branch) throw new Error("mainnet manifest has no branch");
  const price = 1_000_000_000_000_000n;
  const liveNow = BigInt(Math.floor(Date.now() / 1000));
  const pauseGuardian = Keypair.random().publicKey();
  installBranchWorld(fake, branch.contracts, { troveId: 1, price, liveNow, pauseGuardian });
  const clock = lensClock();
  const lensValues = () =>
    matchingLiquidationValues({ ledgerSequence: fake.ledger, price, liveNow, pauseGuardian });
  if (options.lens) {
    installLens(fake);
    fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () => liquidationView(lensValues()));
  }
  const metrics = new BotMetrics(config.runtime.environment);
  const limiters = rigLimiters(options, config, metrics);
  const pool = new RpcPool([fake.url], config.runtime.rpcHeaders, {
    ...options.pool,
    ...(limiters ? { limiters } : {}),
    observer: metrics.rpcRequests.observer("read"),
  });
  const store = new SqliteStore(config.runtime.dataPath);
  store.registerBranch(
    branch,
    config.deployment.manifestFingerprint,
    approvedCompatibilityFingerprint(branch),
  );
  const reader = new StellarLucentReader(
    config.deployment,
    config.runtime.viewerPublicKey,
    pool,
    config.runtime.rpcHeaders,
    config.runtime.lens
      ? { config: config.runtime.lens, observer: metrics.lens, clock: clock.read }
      : null,
  );
  const logger = Fastify({ logger: false }).log;
  const worker = new BranchWorker(
    branch,
    new Reconciler(
      reader,
      store,
      config.runtime.readConcurrency,
      config.runtime.maxTraversalNodes,
      config.runtime.warningRatioBps,
    ),
    new StellarEventSource(pool, config.runtime.eventPageSize),
    store,
    metrics,
    new AlertManager(new NullAlertSink(), logger, 60_000),
    logger,
    2_000_000_000,
    2_000_000_000,
    config.runtime.eventReplayMaxPages,
  );
  return { config, metrics, pool, limiters, store, reader, worker, clock, lensValues };
}

export async function measureLiquidation(
  overrides: Record<string, string> = {},
  lens = false,
): Promise<KeeperMeasurement> {
  return withFake(async (fake, directory) => {
    const { config, pool, store, worker, clock } = liquidationRig(fake, directory, {
      overrides,
      lens,
    });
    try {
      await worker.start();
      const ticks = tickIntervals(config.runtime.pollIntervalMs);
      if (config.runtime.lens) {
        // The first lens read of a branch is its cross-check; steady state starts after it.
        fake.advanceLedger();
        clock.now += ticks.newLedgerMs;
        await worker.eventCycleNow();
      }
      const cycles = [
        await cycle(fake, "event poll, new ledger", ticks.newLedgerMs, async () => {
          fake.advanceLedger();
          clock.now += ticks.newLedgerMs;
          await worker.eventCycleNow();
        }),
        ...(config.runtime.lens
          ? [
              await cycle(
                fake,
                "event poll, lens cross-check",
                config.runtime.lens.crossCheckIntervalMs,
                async () => {
                  fake.advanceLedger();
                  clock.now += config.runtime.lens?.crossCheckIntervalMs ?? 0;
                  await worker.eventCycleNow();
                },
              ),
            ]
          : []),
        await cycle(fake, "event poll, ledger unchanged", ticks.unchangedMs, () =>
          worker.eventCycleNow(),
        ),
        await cycle(fake, "full reconcile", config.runtime.reconcileIntervalMs, async () => {
          fake.advanceLedger();
          await worker.start();
        }),
        await cycle(fake, "health probe", config.runtime.rpcProbeIntervalMs, async () => {
          await pool.probeAll();
        }),
      ];
      return {
        keeper: lens ? "liquidation (lens on)" : "liquidation",
        cycles,
        requestsPerSecond: config.runtime.rpcLimiter.requestsPerSecond,
      };
    } finally {
      worker.stop();
      store.close();
    }
  });
}

/**
 * What an execution-enabled liquidation keeper adds in steady state: the worker reads the signer's
 * XLM balance through the executor's client on every tick. That client now shares the submit
 * pool's transport (counters, gate, readiness), so its requests are visible and counted. The
 * redemption and TTL executors send nothing between actions (redemption automation waits for an
 * approval and TTL renews only what an audit selects), apart from the TTL readiness probe's
 * signer-balance read, one request per `/health/ready` request.
 */
export async function measureExecutionClients(
  overrides: Record<string, string> = {},
): Promise<KeeperMeasurement> {
  return withFake(async (fake, directory) => {
    const rig = liquidationRig(fake, directory, { overrides });
    try {
      const submitPool = new RpcPool([fake.url], rig.config.runtime.submitRpcHeaders, {
        requestTimeoutMs: 30_000,
        observer: rig.metrics.rpcRequests.observer("submit"),
        trackTransportHealth: true,
      });
      const executor = new StellarLiquidationExecutor({
        deployment: { ...rig.config.deployment, submitRpcUrl: fake.url },
        sourceKeypair: null,
        submitHeaders: rig.config.runtime.submitRpcHeaders,
        feePolicy: {
          minimumInclusionFee: rig.config.runtime.minimumInclusionFeeStroops,
          percentile: rig.config.runtime.inclusionFeePercentile,
          multiplierBps: rig.config.runtime.inclusionFeeMultiplierBps,
          flatIncrement: rig.config.runtime.inclusionFeeFlatStroops,
          maximumTransactionFee: rig.config.runtime.maximumTransactionFeeStroops,
        },
        transactionTimeoutSeconds: rig.config.runtime.transactionTimeoutSeconds,
        authLedgerTtl: rig.config.runtime.authLedgerTtl,
        submitRpcPool: submitPool,
      });
      const account = Keypair.random().publicKey();
      const cycles = [
        await cycle(
          fake,
          "signer balance read, every tick",
          rig.config.runtime.pollIntervalMs,
          async () => {
            // The fake holds no account entry, so the SDK reports it missing; the request is real.
            await executor.getSignerBalance(account).catch(() => undefined);
          },
        ),
      ];
      return { keeper: "liquidation (execution client, execution enabled)", cycles };
    } finally {
      rig.worker.stop();
      rig.store.close();
    }
  });
}

export type TtlRig = {
  config: ReturnType<typeof loadTtlConfig>;
  metrics: TtlMetrics;
  pool: RpcPool;
  limiters: RpcLimiterRegistry | null;
  store: TtlSqliteStore;
  service: TtlAuditService;
  dependencies: TtlDependencyMonitor;
};

/** The TTL keeper's audit and dependency loops, wired as `ttl-main` wires them, on a fake RPC. */
export function ttlRig(fake: FakeSorobanRpc, directory: string, options: RigOptions = {}): TtlRig {
  const config = loadTtlConfig(
    mainnetEnv("mainnet-ttl.env.example", join(directory, "t.sqlite"), options.overrides),
  );
  const inventory = buildStaticTtlInventory(config.deployment);
  // Lucent's instance storage as the persistent inventory reads it: an empty trove set.
  const u32 = (value: number) => xdr.ScVal.scvU32(value);
  const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
  const none = xdr.ScVal.scvVoid();
  const storageByContract = new Map<string, Array<[string, xdr.ScVal]>>();
  for (const branch of config.deployment.branches) {
    const { troveManager, stabilityPool, sortedTroves } = branch.contracts;
    for (const contractId of [
      branch.contracts.borrowerOperations,
      branch.contracts.collateralSurplusPool,
      branch.contracts.troveNft,
    ]) {
      storageByContract.set(contractId, [["StorageVersion", u32(1)]]);
    }
    storageByContract.set(troveManager, [
      ["StorageVersion", u32(1)],
      ["ActiveCount", u64(0n)],
      ["LastZombieTrove", none],
    ]);
    storageByContract.set(stabilityPool, [
      ["StorageVersion", u32(1)],
      ["CurrentScale", u64(0n)],
    ]);
    storageByContract.set(sortedTroves, [
      ["StorageVersion", u32(1)],
      ["Size", u64(0n)],
      ["Head", none],
    ]);
  }
  for (const target of inventory.instanceTargets) {
    if (!target.contractId) continue;
    fake.setInstance(
      target.contractId,
      target.expectedWasmHash ?? "stellar-asset",
      storageByContract.get(target.contractId),
    );
    if (target.expectedWasmHash) fake.setWasm(target.expectedWasmHash, Buffer.from([0]));
  }
  const metrics = new TtlMetrics(config.runtime.environment);
  const limiters = rigLimiters(options, config, metrics);
  const pool = new RpcPool([fake.url], config.runtime.rpcHeaders, {
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    ...options.pool,
    ...(limiters ? { limiters } : {}),
    observer: metrics.rpcRequests.observer("read"),
  });
  const store = new TtlSqliteStore(config.runtime.dataPath);
  store.initialize(config.deployment);
  const auditor = new StellarTtlAuditor(
    config.deployment,
    pool,
    config.runtime.thresholds,
    config.runtime.rpcBatchSize,
    undefined,
    createTtlPersistentInventoryRuntime(config, pool, store),
  );
  const service = new TtlAuditService(
    auditor,
    store,
    config.runtime.auditIntervalMs,
    metrics,
    noopLogger,
  );
  const alerts = new AlertManager(new NullAlertSink(), Fastify({ logger: false }).log, 60_000);
  const dependencies = new TtlDependencyMonitor({
    readRpcPool: pool,
    readRpcQuorum: config.runtime.resolutionRpcQuorum,
    intervalMs: Math.max(5_000, Math.min(config.runtime.auditIntervalMs, 60_000)),
    unresolvedAlertAfterMs: 60_000,
    unresolvedAttempts: () => 0,
    metrics,
    alerts,
    logger: noopLogger,
  });
  return { config, metrics, pool, limiters, store, service, dependencies };
}

export async function measureTtl(
  overrides: Record<string, string> = {},
): Promise<KeeperMeasurement> {
  return withFake(async (fake, directory) => {
    const { config, store, service, dependencies } = ttlRig(fake, directory, { overrides });
    try {
      await service.refresh();
      if (service.status().lastError) throw new Error(service.status().lastError ?? "audit failed");
      const cycles = [
        await cycle(fake, "audit", config.runtime.auditIntervalMs, () => service.refresh()),
        await cycle(
          fake,
          "dependency poll",
          Math.max(5_000, Math.min(config.runtime.auditIntervalMs, 60_000)),
          () => dependencies.poll(),
        ),
      ];
      return {
        keeper: "ttl",
        cycles,
        requestsPerSecond: config.runtime.rpcLimiter.requestsPerSecond,
      };
    } finally {
      store.close();
    }
  });
}

export function formatTable(measurements: readonly KeeperMeasurement[]): string {
  const lines: string[] = [];
  for (const { keeper, cycles, requestsPerSecond } of measurements) {
    lines.push(
      `## ${keeper}${requestsPerSecond ? ` (limiter: ${requestsPerSecond} requests/s)` : ""}`,
    );
    for (const c of cycles) {
      const per = Object.entries(c.detail)
        .map(([key, count]) => `${key}=${count}`)
        .join(" ");
      const cyclesPerHour = HOUR_MS / c.intervalMs;
      const total = Object.values(c.counts).reduce((a, b) => a + b, 0);
      const bytes = Object.values(c.bytes).reduce((a, b) => a + b, 0);
      const paced = requestsPerSecond
        ? `, paced >= ${pacedSeconds(total, requestsPerSecond).toFixed(1)} s`
        : "";
      lines.push(
        `- ${c.name}: every ${c.intervalMs} ms (${cyclesPerHour.toFixed(1)}/h): ${total} req/cycle [${per}], ${(bytes / 1024).toFixed(0)} KiB/cycle${paced}`,
      );
    }
    const hourly = perHour(cycles);
    lines.push(
      `- per hour: ${Object.values(hourly)
        .reduce((a, b) => a + b, 0)
        .toFixed(0)} req ` +
        `[${Object.entries(hourly)
          .map(([method, count]) => `${method}=${count.toFixed(0)}`)
          .join(" ")}], ${(perHourBytes(cycles) / 1024 / 1024).toFixed(1)} MiB`,
    );
  }
  return lines.join("\n");
}
