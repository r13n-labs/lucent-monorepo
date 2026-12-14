import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { RATE_SCALE, routeRedemption } from "../src/redemption/domain/routing.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import type { RedemptionResult } from "../src/redemption/ports/redemption-executor.js";
import type {
  RedemptionReader,
  RedemptionSnapshot,
} from "../src/redemption/ports/redemption-reader.js";
import type {
  ChainedSwapQuoteRequest,
  DirectSwapQuoteRequest,
  PreparedSwap,
  SwapExecutor,
  SwapQuote,
  SwapResolutionInput,
} from "../src/redemption/ports/swap-executor.js";
import { RedemptionCycleAutomationWorker } from "../src/redemption/services/cycle-automation-worker.js";
import { cycleEvidence } from "../src/redemption/services/cycle-evidence.js";
import {
  type CycleRedemptionRunner,
  RedemptionCycleService,
} from "../src/redemption/services/cycle-service.js";
import type { DurableExecutionCheckpoint } from "../src/redemption/services/fault-injection.js";
import { SimulatedProcessCrash } from "../src/redemption/services/fault-injection.js";
import { SwapExecutionService } from "../src/redemption/services/swap-execution-service.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function snapshot(nativeSac: string): RedemptionSnapshot {
  const amount = 10_000_000n;
  const branch = {
    id: "xlm",
    token: nativeSac,
    active: true,
    redeemable: true,
    totalDebt: 1_000_000_000n,
    unbackedDebt: 1_000_000_000n,
    price: RATE_SCALE / 5n,
    feeFloor: RATE_SCALE / 200n,
    target: {
      troveId: 1,
      status: "Active" as const,
      entireCollateral: 1_000_000_000n,
      entireDebt: 1_000_000_000n,
      annualInterestRate: RATE_SCALE / 20n,
      collateralRatio: 2n * RATE_SCALE,
      eligible: true,
    },
  };
  return {
    observedAt: new Date().toISOString(),
    ledger: 1n,
    ledgerStart: 1n,
    ledgerEnd: 1n,
    ledgerSpan: 0,
    registry: "registry",
    registryVersion: 9,
    expectedRegistryVersion: 9,
    registryVersionSupported: true,
    starUsd: "starUSD",
    starUsdMatchesDeployment: true,
    tokens: [nativeSac],
    topologyMatchesDeployment: true,
    baseRate: 0n,
    decayedBaseRate: 0n,
    iterationLimit: 1,
    routing: routeRedemption(amount, [branch]),
    branches: [
      {
        ...branch,
        branchManager: "manager",
        registeredBranchMatchesDeployment: true,
        redemptionRate: RATE_SCALE / 100n,
        allocation: amount,
      },
    ],
    projection: {
      redeemedDebt: amount,
      collateralSent: 50_000_000n,
      collateralFee: 500_000n,
      branchesUsed: 1,
      iterations: 1,
      targetBranchId: "xlm",
      targetTroveId: 1,
    },
    blockedReasons: [],
  };
}

class StaticReader implements RedemptionReader {
  constructor(private readonly value: RedemptionSnapshot) {}
  async readSnapshot(amount = 10000000n): Promise<RedemptionSnapshot> {
    return {
      ...this.value,
      observedAt: new Date().toISOString(),
      projection: this.value.projection
        ? {
            ...this.value.projection,
            redeemedDebt: amount,
            collateralSent: amount * 5n,
          }
        : null,
    };
  }
}

class FakeSwapExecutor implements SwapExecutor {
  readonly outputs = new Map<string, bigint>();
  constructor(readonly sourceAccount: string) {}
  async getNativeBalance(): Promise<bigint> {
    return 100_000_000n;
  }
  async getTokenBalance(): Promise<bigint> {
    return 100_000_000n;
  }
  async quoteDirect(request: DirectSwapQuoteRequest): Promise<SwapQuote> {
    return {
      leg: request.leg,
      kind: "direct",
      inputToken: request.inputToken,
      outputToken: request.outputToken,
      amountIn: request.amountIn,
      quotedAmountOut: 10_200_000n,
      minimumAmountOut: 10_100_000n,
      route: [
        {
          poolId: request.poolId,
          poolHash: request.poolHash,
          tokenIn: request.inputToken,
          tokenOut: request.outputToken,
        },
      ],
      swapChainXdr: null,
      quotedAt: new Date().toISOString(),
    };
  }
  async quoteChained(request: ChainedSwapQuoteRequest): Promise<SwapQuote> {
    return {
      leg: request.leg,
      kind: "chained",
      inputToken: request.inputToken,
      outputToken: request.outputToken,
      amountIn: request.amountIn,
      quotedAmountOut: 20_000_000n,
      minimumAmountOut: 19_000_000n,
      route: [
        {
          poolId: "pool",
          poolHash: "11".repeat(32),
          tokenIn: request.inputToken,
          tokenOut: request.outputToken,
        },
      ],
      swapChainXdr: "AAAA",
      quotedAt: new Date().toISOString(),
    };
  }
  async verifyCompatibility(): Promise<void> {}
  async prepare(quote: SwapQuote): Promise<PreparedSwap> {
    return {
      quote,
      simulationLedger: 2n,
      simulationResultJson: "{}",
      projectedAmountOut: quote.quotedAmountOut,
      sourceSequence: quote.leg === "buy-star-usd" ? 2n : 4n,
      minTime: 0n,
      maxTime: BigInt(Math.floor(Date.now() / 1_000) + 120),
      inclusionFee: 100n,
      resourceFee: 0n,
      totalFee: 100n,
      internal: null,
    };
  }
  async sign(prepared: PreparedSwap) {
    const hash = prepared.quote.leg === "buy-star-usd" ? "ab".repeat(32) : "cd".repeat(32);
    this.outputs.set(hash, prepared.projectedAmountOut);
    return { envelopeXdr: `${prepared.quote.leg}-envelope`, transactionHash: hash };
  }
  async submit(_envelope: string, hash: string) {
    return { status: "PENDING" as const, hash, latestLedger: 2n, responseJson: "{}" };
  }
  async resolveOnce(attempt: SwapResolutionInput) {
    return {
      status: "confirmed" as const,
      ledger: 3n,
      amountOut: attempt.transactionHash
        ? (this.outputs.get(attempt.transactionHash) ?? null)
        : null,
    };
  }
}

class FakeRedemptionRunner implements CycleRedemptionRunner {
  partial = false;
  readonly networkFingerprint = "network";
  constructor(
    readonly sourceAccount: string,
    private readonly store: RedemptionSqliteStore,
    private readonly result: RedemptionResult,
  ) {}
  async run(_hooks = {}, attemptId = "redeem", amount = this.result.requestedDebt) {
    const result = {
      ...this.result,
      requestedDebt: amount,
      allocatedDebt: amount,
      redeemedDebt: this.partial ? (amount * 99n) / 100n : amount,
      collateralSent:
        (this.result.collateralSent * (this.partial ? (amount * 99n) / 100n : amount)) /
        this.result.requestedDebt,
    };
    const existing = this.store.get(attemptId);
    if (existing)
      return {
        mode: "recovery" as const,
        attempt: existing,
        projected: existing.result,
        evidence: null,
      };
    let attempt = this.store.create({
      id: attemptId,
      networkFingerprint: this.networkFingerprint,
      sourceAccount: this.sourceAccount,
      amount,
      maximumFee: 1n,
      preflight: {},
    });
    attempt = this.store.transition(attempt.id, "Simulating");
    attempt = this.store.transition(attempt.id, "Simulated", {
      sourceSequence: 3n,
      maxTime: BigInt(Math.floor(Date.now() / 1_000) + 120),
      totalFee: 100n,
    });
    attempt = this.store.transition(attempt.id, "Signed", {
      signedEnvelopeXdr: "redeem-envelope",
      transactionHash: "redeem-hash",
    });
    attempt = this.store.transition(attempt.id, "SendStarted");
    attempt = this.store.transition(attempt.id, "Submitted");
    attempt = this.store.transition(attempt.id, "Confirmed", { result });
    return { mode: "submitted" as const, attempt, projected: result, evidence: null };
  }
}

function setup(environment: NodeJS.ProcessEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-service-"));
  directories.push(directory);
  const keypair = Keypair.random();
  const config = loadRedemptionConfig({
    LUCENT_ENV: "testnet",
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
    LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
    LUCENT_SUBMIT_RPC_URL: "https://soroban-testnet.stellar.org",
    LUCENT_HORIZON_URL: "https://horizon-testnet.stellar.org",
    LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    REDEMPTION_REDEEMER_SECRET: keypair.secret(),
    REDEMPTION_EXECUTION_ENABLED: "true",
    REDEMPTION_SUBMIT_ENABLED: "true",
    REDEMPTION_ALLOW_TESTNET_EXECUTION: "true",
    REDEMPTION_FUNDING_MODE: "aquarius",
    REDEMPTION_MAX_TRANSACTION_FEE_STROOPS: "10000",
    REDEMPTION_AQUARIUS_API_URL: "https://amm-api-testnet.aqua.network/api/external/v2",
    REDEMPTION_AQUARIUS_ROUTER_ID: "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD",
    REDEMPTION_AQUARIUS_ROUTER_WASM_SHA256:
      "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3",
    REDEMPTION_SETTLEMENT_ASSET_CODE: "USDC",
    REDEMPTION_SETTLEMENT_ASSET_ISSUER: "GAHPYWLK6YRN7CVYZOO4H3VDRZ7PVF5UJGLZCSPAEIKJE2XSWF5LAGER",
    REDEMPTION_SETTLEMENT_ASSET_SAC: "CAZRY5GSFBFXD7H6GAFBA5YGYQTDXU4QKWKMYFWBAZFUCURN3WKX6LF5",
    REDEMPTION_AQUARIUS_BUY_POOL_ID: "CD5RDA7NGABBS5N6C7MHI2IZVUYXIHUKTUU6D422Q2DZXYDCI6M75VQ5",
    REDEMPTION_AQUARIUS_BUY_POOL_HASH:
      "b5dc022856262161447a4bc2ab1e98672ef2dbd1fc9b8c85b13ac92970bfb210",
    REDEMPTION_AQUARIUS_POOL_WASM_SHA256_ALLOWLIST:
      "22dff7242d2bc0ea4a4727b4b2cac33b188304d5945740ad24d8a33a5d22741e",
    REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST:
      "CA3ONLQ2ICEVLKPN6DVOISTH4P2Q6K5EDH6RFTVVQ3LCJ6CZLT2FD466",
    REDEMPTION_DATA_PATH: join(directory, "state.sqlite"),
    ...environment,
  });
  const store = new RedemptionSqliteStore(config.runtime.dataPath);
  const swaps = new FakeSwapExecutor(keypair.publicKey());
  const swapExecution = new SwapExecutionService("network", swaps, store, {
    submitEnabled: true,
    maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
    transactionTimeoutSeconds: 120,
    confirmationPollMs: 1,
  });
  const redemption = new FakeRedemptionRunner(keypair.publicKey(), store, {
    requestedDebt: config.runtime.amount,
    allocatedDebt: config.runtime.amount,
    redeemedDebt: config.runtime.amount,
    collateralSent: 50_000_000n,
    collateralFee: 500_000n,
    branchesUsed: 1,
  });
  const reader = new StaticReader(snapshot(config.deployment.nativeXlmSac));
  const service = new RedemptionCycleService(
    config,
    reader,
    swaps,
    swapExecution,
    redemption,
    store,
  );
  return { service, store, config, swaps, redemption, reader };
}

describe("Aquarius-funded redemption cycle", () => {
  it("confirms buy, redeem, and sell in order with realized end-to-end profit", async () => {
    const { service, store } = setup();
    let approvals = 0;
    const cycle = await service.run({
      submitEnabled: true,
      authorizeFirstSubmission: () => {
        approvals += 1;
      },
    });

    expect(approvals).toBe(1);
    expect(cycle.state).toBe("Confirmed");
    expect(cycle.result).toMatchObject({
      boughtStarUsd: 10_200_000n,
      redeemedStarUsd: 10_000_000n,
      collateralReceived: 50_000_000n,
      settlementReceived: 20_000_000n,
      maximumFeeBudgetStroops: 300n,
      grossSettlementProfit: 9_800_000n,
      conservativeProfitAfterMaximumFees: 9_799_880n,
    });
    expect(store.getSwap(cycle.buyAttemptId)?.state).toBe("Confirmed");
    expect(store.get(cycle.redemptionAttemptId)?.state).toBe("Confirmed");
    expect(store.getSwap(cycle.sellAttemptId)?.state).toBe("Confirmed");
    store.close();
  });

  it("records a profitable plan without signing when submission is disabled", async () => {
    const { service, store } = setup();
    const cycle = await service.run({ submitEnabled: false });
    expect(cycle.state).toBe("SimulationOnly");
    expect(store.listRecentSwaps("network", service.sourceAccount)).toEqual([]);
    store.close();
  });

  it("does not mutate an active execution cycle from simulation mode", async () => {
    const { service, store } = setup();
    const decision = await service.plan();
    const active = store.createCycle({
      id: "live-cycle",
      networkFingerprint: service.networkFingerprint,
      sourceAccount: service.sourceAccount,
      plan: decision.plan,
    });

    await expect(service.run({ submitEnabled: false })).rejects.toThrow(
      /simulation mode cannot mutate active cycle/,
    );
    expect(store.getCycle(active.id)?.state).toBe("Created");
    store.close();
  });

  it("latches manual intervention even when a later simulation record exists", async () => {
    const { service, store } = setup();
    const decision = await service.plan();
    let exposed = store.createCycle({
      id: "exposed-cycle",
      networkFingerprint: service.networkFingerprint,
      sourceAccount: service.sourceAccount,
      plan: decision.plan,
    });
    exposed = store.transitionCycle(exposed.id, "Buying");
    store.transitionCycle(exposed.id, "ManualIntervention", {
      errorClassification: "ambiguous_buy",
      errorMessage: "inventory ownership is unresolved",
    });

    expect((await service.run({ submitEnabled: false })).state).toBe("SimulationOnly");
    await expect(service.run({ submitEnabled: true })).rejects.toThrow(/manual intervention/);
    expect(store.listRecentCycles(service.networkFingerprint, service.sourceAccount)).toHaveLength(
      2,
    );
    store.close();
  });

  it("does not let a terminal stable ID hide a different active cycle", async () => {
    const { service, store } = setup();
    const terminal = await service.run({ submitEnabled: true, cycleId: "terminal-cycle" });
    expect(terminal.state).toBe("Confirmed");
    store.createCycle({
      id: "different-active-cycle",
      networkFingerprint: service.networkFingerprint,
      sourceAccount: service.sourceAccount,
      plan: terminal.plan,
    });

    await expect(service.run({ submitEnabled: true, cycleId: terminal.id })).rejects.toThrow(
      /active redemption cycle different-active-cycle must be recovered first/,
    );
    store.close();
  });

  const cycleCheckpoints = [
    "cycle-buying",
    "cycle-bought",
    "cycle-redeeming",
    "cycle-redeemed",
    "cycle-selling",
    "cycle-confirmed",
  ] as const satisfies readonly DurableExecutionCheckpoint[];

  for (const checkpoint of cycleCheckpoints) {
    it(`resumes the durable cycle after ${checkpoint}`, async () => {
      const { service, store } = setup();
      await expect(
        service.run({
          submitEnabled: true,
          cycleId: "chaos-cycle",
          afterDurableCheckpoint(current) {
            if (current === checkpoint) throw new SimulatedProcessCrash(current);
          },
        }),
      ).rejects.toThrow(SimulatedProcessCrash);

      const recovered = await service.run({ submitEnabled: true, cycleId: "chaos-cycle" });
      expect(recovered.state).toBe("Confirmed");
      expect(store.listActiveCycles(service.networkFingerprint, service.sourceAccount)).toEqual([]);
      store.close();
    });
  }
});

function automaticSetup(extra: NodeJS.ProcessEnv = {}) {
  const context = setup({
    REDEMPTION_SIZING_MODE: "automatic",
    REDEMPTION_SIZING_MIN_BASE_UNITS: "1000000",
    REDEMPTION_SIZING_MAX_BASE_UNITS: "3000000",
    REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT: "4000000",
    REDEMPTION_CYCLE_DAILY_SPEND_LIMIT: "8000000",
    REDEMPTION_SIZING_MAX_CANDIDATES: "3",
    REDEMPTION_REQUIRE_APPROVAL: "false",
    ...extra,
  });
  const originalBuy = context.swaps.quoteDirect.bind(context.swaps);
  vi.spyOn(context.swaps, "quoteDirect").mockImplementation(async (request) => {
    const quote = await originalBuy(request);
    return {
      ...quote,
      quotedAmountOut: (request.amountIn * 10000n) / 9800n,
      minimumAmountOut: (request.amountIn * 9900n) / 9800n,
    };
  });
  const originalSell = context.swaps.quoteChained.bind(context.swaps);
  vi.spyOn(context.swaps, "quoteChained").mockImplementation(async (request) => {
    const quote = await originalSell(request);
    const amount = request.amountIn / 5n;
    const output =
      amount <= 1000000n
        ? (amount * 110n) / 100n
        : amount <= 2000000n
          ? (amount * 115n) / 100n
          : (amount * 80n) / 100n;
    return { ...quote, quotedAmountOut: output, minimumAmountOut: (output * 99n) / 100n };
  });
  return context;
}

describe("automatic redemption sizing", () => {
  it("bounds concurrent candidate reads and keeps evidence ordered when reads finish out of order", async () => {
    const { service, store, reader } = automaticSetup({ REDEMPTION_SIZING_MAX_CANDIDATES: "6" });
    const original = reader.readSnapshot.bind(reader);
    let active = 0;
    let peak = 0;
    const finished: bigint[] = [];
    vi.spyOn(reader, "readSnapshot").mockImplementation(async (amount) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, amount === 1000000n ? 20 : 1));
      const result = await original(amount);
      active--;
      if (amount !== undefined) finished.push(amount);
      return result;
    });
    await service.plan();
    expect(peak).toBe(3);
    expect(finished[0]).not.toBe(1000000n);
    expect(service.latestSizingDecision?.candidates.map((candidate) => candidate.amount)).toEqual([
      "1000000",
      "1400000",
      "1800000",
      "2200000",
      "2600000",
      "3000000",
    ]);
    store.close();
  });

  it("does not use larger parallel results when the smallest reference failed", async () => {
    const { service, store, reader, swaps } = automaticSetup();
    const original = reader.readSnapshot.bind(reader);
    vi.spyOn(reader, "readSnapshot").mockImplementation(async (amount) => {
      if (amount === 1000000n) throw new Error("reference unavailable");
      return original(amount);
    });
    const sign = vi.spyOn(swaps, "sign");
    await expect(service.run({ submitEnabled: true })).rejects.toThrow(/no profitable/);
    expect(sign).not.toHaveBeenCalled();
    expect(service.latestSizingDecision?.selectedAmount).toBeNull();
    store.close();
  });

  it("chooses the best evaluated size, carries it into redemption, and persists evidence", async () => {
    const { service, store, redemption, config } = automaticSetup();
    const execute = vi.spyOn(redemption, "run");
    const cycle = await service.run({ submitEnabled: true, cycleId: "automatic-proof" });
    expect(cycle.state).toBe("Confirmed");
    expect(cycle.plan.redemptionAmount).toBe(2000000n);
    expect(cycle.plan.settlementInput).toBeLessThan(2000000n);
    expect(config.runtime.amount).toBe(10000000n);
    expect(execute.mock.calls[0]?.[2]).toBe(2000000n);
    expect(cycle.result?.redeemedStarUsd).toBe(2000000n);
    expect(store.getCycle(cycle.id)?.plan.sizing?.selectedAmount).toBe("2000000");
    expect(cycle.plan.sizing?.candidates[2]?.blockers.length).toBeGreaterThan(0);
    store.close();
  });

  it("caps capital and rejects candidates beyond the wallet reserve", async () => {
    const { service, store, swaps } = automaticSetup({
      REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT: "1500000",
      REDEMPTION_CYCLE_MIN_SETTLEMENT_RESERVE_BASE_UNITS: "1000000",
    });
    vi.spyOn(swaps, "getTokenBalance").mockResolvedValue(2100000n);
    const decision = await service.plan();
    expect(decision.plan.redemptionAmount).toBe(1000000n);
    expect(decision.plan.settlementInput).toBeLessThanOrEqual(1100000n);
    store.close();
  });

  it("rejects insufficient absolute profit or percentage margin without signing", async () => {
    for (const policy of [
      { REDEMPTION_CYCLE_MIN_PROFIT_BASE_UNITS: "10000000" },
      { REDEMPTION_CYCLE_MIN_PROFIT_BPS: "9000" },
    ]) {
      const { service, store, swaps } = automaticSetup(policy);
      const sign = vi.spyOn(swaps, "sign");
      await expect(service.run({ submitEnabled: true })).rejects.toThrow(/no profitable/);
      expect(sign).not.toHaveBeenCalled();
      expect(store.listActiveCycles(service.networkFingerprint, service.sourceAccount)).toEqual([]);
      store.close();
    }
  });

  it("rejects a projected partial fill instead of purchasing unusable inventory", async () => {
    const { service, store, reader } = automaticSetup();
    const original = reader.readSnapshot.bind(reader);
    vi.spyOn(reader, "readSnapshot").mockImplementation(async (amount) => {
      const value = await original(amount);
      if (value.projection) value.projection.redeemedDebt = 1n;
      return value;
    });
    await expect(service.plan()).rejects.toThrow(/no profitable/);
    expect(
      service.latestSizingDecision?.candidates.every((c) =>
        c.blockers.includes("candidate cannot be fully redeemed"),
      ),
    ).toBe(true);
    store.close();
  });

  it("rechecks economics at the signature boundary and preserves approval on rejection", async () => {
    const { service, store, swaps } = automaticSetup();
    const original = swaps.quoteChained.bind(swaps);
    let changed = false;
    vi.spyOn(swaps, "quoteChained").mockImplementation(async (request) => {
      const quote = await original(request);
      return changed ? { ...quote, quotedAmountOut: 1n, minimumAmountOut: 1n } : quote;
    });
    const sign = vi.spyOn(swaps, "sign");
    const approve = vi.fn();
    await expect(
      service.run({
        submitEnabled: true,
        authorizeFirstSubmission: approve,
        afterDurableCheckpoint: (checkpoint) => {
          if (checkpoint === "swap-simulated") changed = true;
        },
      }),
    ).rejects.toThrow(/opportunity changed/);
    expect(sign).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    store.close();
  });

  it("recovers the persisted amount after restart even if the fixed amount changes", async () => {
    const { service, store, config, swaps } = automaticSetup();
    const sign = vi.spyOn(swaps, "sign");
    await expect(
      service.run({
        submitEnabled: true,
        cycleId: "sizing-restart",
        afterDurableCheckpoint: (checkpoint) => {
          if (checkpoint === "cycle-bought") throw new SimulatedProcessCrash(checkpoint);
        },
      }),
    ).rejects.toThrow(SimulatedProcessCrash);
    config.runtime.amount = 9999999n;
    const cycle = await service.run({ submitEnabled: true, cycleId: "sizing-restart" });
    expect(cycle.state).toBe("Confirmed");
    expect(cycle.result?.redeemedStarUsd).toBe(2000000n);
    expect(sign.mock.calls.filter((call) => call[0].quote.leg === "buy-star-usd")).toHaveLength(1);
    store.close();
  });

  it("does not reset the daily capital budget across subsequent cycles", async () => {
    const { service, store } = automaticSetup({
      REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT: "2500000",
      REDEMPTION_CYCLE_DAILY_SPEND_LIMIT: "2500000",
    });
    const first = await service.run({ submitEnabled: true });
    expect(first.state).toBe("Confirmed");
    expect(store.cycleSpendSince(service.sourceAccount, "2000-01-01T00:00:00.000Z")).toBe(
      first.plan.settlementInput,
    );
    await expect(service.run({ submitEnabled: true })).rejects.toThrow(/no profitable/);
    store.close();
  });

  it("automatically waits through a losing market, then selects and executes without approval", async () => {
    const { service, store, swaps, config } = automaticSetup();
    const original = swaps.quoteChained.bind(swaps);
    let profitable = false;
    vi.spyOn(swaps, "quoteChained").mockImplementation(async (request) => {
      const quote = await original(request);
      return profitable ? quote : { ...quote, quotedAmountOut: 1n, minimumAmountOut: 1n };
    });
    const worker = new RedemptionCycleAutomationWorker(
      config,
      service,
      store,
      new RedemptionMetrics("testnet", config.runtime.maximumFee),
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    );
    const sign = vi.spyOn(swaps, "sign");
    worker.resume();
    await worker.tick();
    expect(sign).not.toHaveBeenCalled();
    expect(worker.status().latestSizingDecision?.selectedAmount).toBeNull();
    profitable = true;
    worker.resume(); // clears retry delay, without granting approval
    await Promise.all([worker.tick(), worker.tick(), worker.tick()]);
    expect(worker.status()).toMatchObject({
      latestCycleState: "Confirmed",
      approvalRequired: false,
    });
    expect(sign).toHaveBeenCalledTimes(2);
    expect(store.listRecentCycles(service.networkFingerprint, service.sourceAccount)).toHaveLength(
      1,
    );
    worker.pause();
    await worker.tick();
    expect(sign).toHaveBeenCalledTimes(2);
    store.close();
  });
});

describe("automatic sizing evidence and failure boundaries", () => {
  it("exports only public evidence with hashes and residual inventory", async () => {
    const { service, store } = automaticSetup();
    const cycle = await service.run({ submitEnabled: true });
    const evidence = cycleEvidence(store, cycle);
    expect(evidence.legs.map((leg) => leg.state)).toEqual(["Confirmed", "Confirmed", "Confirmed"]);
    expect(evidence.legs[0]?.explorerUrl).toContain("https://stellar.expert/explorer/testnet/tx/");
    expect(evidence.sizing.mode).toBe("automatic");
    expect(evidence.residualStarUsd).toBeGreaterThanOrEqual(0n);
    const json = JSON.stringify(evidence, (_, value) =>
      typeof value === "bigint" ? value.toString() : value,
    );
    for (const forbidden of [
      "signedEnvelope",
      "envelope",
      "simulationResult",
      "preflightJson",
      "swapChainXdr",
      "AAAA",
    ]) {
      expect(json).not.toContain(forbidden);
    }
    store.close();
  });

  it("rejects expired or unavailable quotes without signing", async () => {
    for (const missing of [false, true]) {
      const { service, store, swaps } = automaticSetup();
      const original = swaps.quoteDirect.bind(swaps);
      vi.spyOn(swaps, "quoteDirect").mockImplementation(async (request) => {
        if (missing) throw new Error("quote provider unavailable");
        return { ...(await original(request)), quotedAt: "2000-01-01T00:00:00.000Z" };
      });
      const sign = vi.spyOn(swaps, "sign");
      await expect(service.run({ submitEnabled: true })).rejects.toThrow(/no profitable/);
      expect(sign).not.toHaveBeenCalled();
      expect(service.latestSizingDecision?.candidates[0]?.blockers[0]).toMatch(/stale|unavailable/);
      store.close();
    }
  });

  it("latches an unexpected actual partial redemption even after successfully selling collateral", async () => {
    const { service, store, redemption } = automaticSetup();
    redemption.partial = true;
    const cycle = await service.run({ submitEnabled: true });
    expect(cycle.state).toBe("ManualIntervention");
    expect(store.getSwap(cycle.sellAttemptId)?.state).toBe("Confirmed");
    expect(cycle.result?.redeemedStarUsd).toBe(1980000n);
    await expect(service.run({ submitEnabled: true })).rejects.toThrow(/manual intervention/);
    store.close();
  });

  it("does not sign an unsigned automatic cycle under a changed sizing policy", async () => {
    const { service, store, swaps, config } = automaticSetup();
    const sign = vi.spyOn(swaps, "sign");
    await expect(
      service.run({
        submitEnabled: true,
        afterDurableCheckpoint: (checkpoint) => {
          if (checkpoint === "swap-simulated" && config.runtime.aquarius?.sizing)
            config.runtime.aquarius.sizing.maximumAmount = 9000000n;
        },
      }),
    ).rejects.toThrow(/policy changed/);
    expect(sign).not.toHaveBeenCalled();
    store.close();
  });

  it("starts unattended automatic sizing paused even when the database was resumed previously", async () => {
    const { service, store, config } = automaticSetup();
    store.setPaused(false);
    const worker = new RedemptionCycleAutomationWorker(
      config,
      service,
      store,
      new RedemptionMetrics("testnet", config.runtime.maximumFee),
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    );
    await worker.start();
    expect(worker.status().paused).toBe(true);
    expect(store.listRecentCycles(service.networkFingerprint, service.sourceAccount)).toHaveLength(
      0,
    );
    await worker.stop();
    store.close();
  });
});
