import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import type { RedemptionAppConfig } from "../src/redemption/config/schema.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import type { RedemptionCycle } from "../src/redemption/domain/cycle.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import { RedemptionCycleAutomationWorker } from "../src/redemption/services/cycle-automation-worker.js";
import type { RedemptionCycleRunOptions } from "../src/redemption/services/cycle-service.js";
import type { RedemptionCycleService } from "../src/redemption/services/cycle-service.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-worker-"));
  directories.push(directory);
  const base = loadRedemptionConfig({
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
    REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
    REDEMPTION_EXECUTION_ENABLED: "true",
    REDEMPTION_SUBMIT_ENABLED: "true",
    REDEMPTION_OPERATOR_TOKEN: "o".repeat(32),
    REDEMPTION_DATA_PATH: join(directory, "state.sqlite"),
  });
  const config: RedemptionAppConfig = {
    ...base,
    runtime: {
      ...base.runtime,
      automationEnabled: true,
      fundingMode: "aquarius",
      cycleExecutionEnabled: true,
      requireApproval: true,
      operatorToken: "o".repeat(32),
      aquarius: {
        apiUrl: "https://example.test",
        routerId: "router",
        routerWasmSha256: "00".repeat(32),
        settlementAssetCode: "USDC",
        settlementAssetIssuer: "issuer",
        settlementAssetSac: "settlement",
        buyPoolId: "buy-pool",
        buyPoolHash: "11".repeat(32),
        poolWasmSha256Allowlist: ["22".repeat(32)],
        sellPoolAllowlist: ["sell-pool"],
        buyBufferBps: 200n,
        buySlippageBps: 100n,
        sellSlippageBps: 100n,
        minimumProfitBaseUnits: 0n,
        minimumSettlementReserveBaseUnits: 0n,
        maximumRouteHops: 4,
        quoteTtlMs: 30_000,
      },
    },
  };
  const store = new RedemptionSqliteStore(config.runtime.dataPath);
  const now = new Date().toISOString();
  const quote = {
    leg: "buy-star-usd" as const,
    kind: "direct" as const,
    inputToken: "settlement",
    outputToken: "starUSD",
    amountIn: 10n,
    quotedAmountOut: 10n,
    minimumAmountOut: 10n,
    route: [],
    swapChainXdr: null,
    quotedAt: now,
  };
  const confirmed: RedemptionCycle = {
    id: "cycle",
    networkFingerprint: "network",
    sourceAccount: "source",
    state: "Confirmed",
    plan: {
      redemptionAmount: 10n,
      settlementInput: 10n,
      expectedCollateral: 50n,
      buyQuote: quote,
      initialSellQuote: {
        ...quote,
        leg: "sell-collateral",
        kind: "chained",
        inputToken: "xlm",
        outputToken: "settlement",
        amountIn: 50n,
        quotedAmountOut: 20n,
        minimumAmountOut: 19n,
        swapChainXdr: "AAAA",
      },
      activeSellQuote: null,
      maximumFeeReserveSettlement: 1n,
      worstCaseSettlementOutput: 19n,
      worstCaseProfit: 8n,
      plannedAt: now,
    },
    buyAttemptId: "cycle:buy",
    redemptionAttemptId: "cycle:redeem",
    sellAttemptId: "cycle:sell",
    result: {
      boughtStarUsd: 10n,
      redeemedStarUsd: 10n,
      collateralReceived: 50n,
      settlementReceived: 20n,
      maximumFeeBudgetStroops: 1n,
      maximumFeeBudgetCostSettlement: 1n,
      grossSettlementProfit: 10n,
      conservativeProfitAfterMaximumFees: 9n,
      actualFeeStroops: null,
      estimatedActualFeeCostSettlement: null,
      estimatedNetProfitAfterActualFees: null,
    },
    errorClassification: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  let calls = 0;
  const cycles = {
    networkFingerprint: "network",
    sourceAccount: "source",
    run: async (options: RedemptionCycleRunOptions) => {
      calls += 1;
      await options.allowTransaction?.("buy");
      await options.authorizeFirstSubmission?.();
      await options.allowNextLeg?.("Bought");
      await options.allowTransaction?.("redeem");
      await options.allowNextLeg?.("Redeemed");
      await options.allowTransaction?.("sell");
      return confirmed;
    },
  } as unknown as RedemptionCycleService;
  const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
  const worker = new RedemptionCycleAutomationWorker(config, cycles, store, metrics, {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  });
  return { worker, store, confirmed, calls: () => calls };
}

function persistConfirmed(
  store: RedemptionSqliteStore,
  template: RedemptionCycle,
  id: string,
): void {
  let cycle = store.createCycle({
    id,
    networkFingerprint: template.networkFingerprint,
    sourceAccount: template.sourceAccount,
    plan: template.plan,
  });
  for (const state of ["Buying", "Bought", "Redeeming", "Redeemed", "Selling"] as const) {
    cycle = store.transitionCycle(cycle.id, state);
  }
  store.transitionCycle(cycle.id, "Confirmed", { result: template.result });
}

function persistRejected(
  store: RedemptionSqliteStore,
  template: RedemptionCycle,
  id: string,
): void {
  const cycle = store.createCycle({
    id,
    networkFingerprint: template.networkFingerprint,
    sourceAccount: template.sourceAccount,
    plan: template.plan,
  });
  store.transitionCycle(cycle.id, "PolicyRejected", {
    errorClassification: "test-policy",
    errorMessage: "newer policy rejection",
  });
}

describe("redemption cycle automation worker", () => {
  it("stays paused, requires approval, and consumes it only at the buy signature boundary", async () => {
    const { worker, store, calls } = setup();
    await worker.tick();
    expect(calls()).toBe(0);

    worker.resume();
    await worker.tick();
    expect(calls()).toBe(0);

    worker.approveOnce();
    await worker.tick();
    expect(calls()).toBe(1);
    expect(worker.status()).toMatchObject({
      latestCycleState: "Confirmed",
      approvalPending: false,
      lastError: null,
    });
    store.close();
  });

  it("keeps cooldown anchored to the latest confirmation when a rejection is newer", async () => {
    const { worker, store, confirmed, calls } = setup();
    persistConfirmed(store, confirmed, "confirmed-first");
    persistRejected(store, confirmed, "rejected-second");
    worker.resume();
    expect(() => worker.approveOnce()).toThrow(/cooldown remains active/);

    await worker.tick();

    expect(calls()).toBe(0);
    expect(worker.status()).toMatchObject({
      latestCycleId: "confirmed-first",
      policyReady: false,
    });
    expect(worker.status().policyBlockers).toContain("redemption cycle cooldown is active");
    store.close();
  });

  it("keeps a manual-exposure latch visible when a rejection is newer", async () => {
    const { worker, store, confirmed, calls } = setup();
    let exposed = store.createCycle({
      id: "exposed-first",
      networkFingerprint: confirmed.networkFingerprint,
      sourceAccount: confirmed.sourceAccount,
      plan: confirmed.plan,
    });
    exposed = store.transitionCycle(exposed.id, "Buying");
    store.transitionCycle(exposed.id, "ManualIntervention", {
      errorClassification: "test-exposure",
      errorMessage: "inventory is unresolved",
    });
    persistRejected(store, confirmed, "rejected-second");
    worker.resume();
    expect(() => worker.approveOnce()).toThrow(/unresolved inventory exposure/);

    await worker.tick();

    expect(calls()).toBe(0);
    expect(worker.status()).toMatchObject({
      latestCycleId: "exposed-first",
      unresolvedExposureCycleId: "exposed-first",
      policyReady: false,
      lastError: "inventory is unresolved",
    });
    expect(worker.status().policyBlockers).toContain(
      "an earlier redemption cycle has unresolved inventory exposure",
    );
    store.close();
  });

  it("does not spin an active cycle at an unsigned boundary while paused", async () => {
    const { worker, store, confirmed, calls } = setup();
    let cycle = store.createCycle({
      id: "paused-boundary",
      networkFingerprint: confirmed.networkFingerprint,
      sourceAccount: confirmed.sourceAccount,
      plan: confirmed.plan,
    });
    cycle = store.transitionCycle(cycle.id, "Buying");
    store.transitionCycle(cycle.id, "Bought");

    await worker.tick();

    expect(calls()).toBe(0);
    expect(store.getCycle(cycle.id)?.state).toBe("Bought");
    store.close();
  });
});
