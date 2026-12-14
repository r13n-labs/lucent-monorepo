import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import type { RedemptionCyclePlan } from "../src/redemption/domain/cycle.js";
import type { SwapQuote } from "../src/redemption/ports/swap-executor.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function quote(leg: SwapQuote["leg"]): SwapQuote {
  const buy = leg === "buy-star-usd";
  return {
    leg,
    kind: buy ? "direct" : "chained",
    inputToken: buy ? "settlement" : "xlm",
    outputToken: buy ? "starUSD" : "settlement",
    amountIn: buy ? 10_200_000n : 50_000_000n,
    quotedAmountOut: buy ? 10_100_000n : 20_000_000n,
    minimumAmountOut: buy ? 10_000_000n : 19_000_000n,
    route: [{ poolId: "pool", poolHash: "00".repeat(32), tokenIn: "a", tokenOut: "b" }],
    swapChainXdr: buy ? null : "AAAA",
    quotedAt: new Date().toISOString(),
  };
}

function plan(): RedemptionCyclePlan {
  return {
    redemptionAmount: 10_000_000n,
    settlementInput: 10_200_000n,
    expectedCollateral: 50_000_000n,
    buyQuote: quote("buy-star-usd"),
    initialSellQuote: quote("sell-collateral"),
    activeSellQuote: null,
    maximumFeeReserveSettlement: 10_000n,
    worstCaseSettlementOutput: 19_000_000n,
    worstCaseProfit: 8_790_000n,
    plannedAt: new Date().toISOString(),
  };
}

describe("redemption cycle persistence", () => {
  it("round-trips bigint plans, deterministic leg IDs, and swap recovery data", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-store-"));
    directories.push(directory);
    const store = new RedemptionSqliteStore(join(directory, "state.sqlite"));
    let cycle = store.createCycle({
      id: "cycle-1",
      networkFingerprint: "network",
      sourceAccount: "source",
      plan: { ...plan(), maxIterations: 1000 },
    });
    expect(cycle).toMatchObject({
      state: "Created",
      buyAttemptId: "cycle-1:buy",
      redemptionAttemptId: "cycle-1:redeem",
      sellAttemptId: "cycle-1:sell",
      plan: { settlementInput: 10_200_000n, maxIterations: 1000 },
    });

    cycle = store.transitionCycle(cycle.id, "Buying");
    let swap = store.createSwap({
      id: cycle.buyAttemptId,
      cycleId: cycle.id,
      networkFingerprint: cycle.networkFingerprint,
      sourceAccount: cycle.sourceAccount,
      quote: cycle.plan.buyQuote,
    });
    swap = store.transitionSwap(swap.id, "Simulating");
    swap = store.transitionSwap(swap.id, "Simulated", {
      sourceSequence: 2n,
      maxTime: 3n,
      totalFee: 4n,
    });
    swap = store.transitionSwap(swap.id, "Signed", {
      signedEnvelopeXdr: "envelope",
      transactionHash: "hash",
    });

    expect(store.listActiveCycles("network", "source")).toHaveLength(1);
    expect(store.listActiveSwaps("network", "source")[0]).toMatchObject({
      state: "Signed",
      sourceSequence: 2n,
      signedEnvelopeXdr: "envelope",
    });
    store.close();
  });

  it("enforces one active full cycle per signer", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-store-"));
    directories.push(directory);
    const store = new RedemptionSqliteStore(join(directory, "state.sqlite"));
    store.createCycle({ id: "a", networkFingerprint: "n", sourceAccount: "s", plan: plan() });
    expect(() =>
      store.createCycle({ id: "b", networkFingerprint: "n", sourceAccount: "s", plan: plan() }),
    ).toThrow();
    store.close();
  });

  it("queries confirmed cooldowns and manual exposure independently of newer records", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-store-"));
    directories.push(directory);
    const store = new RedemptionSqliteStore(join(directory, "state.sqlite"));
    let confirmed = store.createCycle({
      id: "confirmed",
      networkFingerprint: "n",
      sourceAccount: "s",
      plan: plan(),
    });
    for (const state of ["Buying", "Bought", "Redeeming", "Redeemed", "Selling"] as const) {
      confirmed = store.transitionCycle(confirmed.id, state);
    }
    store.transitionCycle(confirmed.id, "Confirmed", {
      result: {
        boughtStarUsd: 10n,
        redeemedStarUsd: 10n,
        collateralReceived: 50n,
        settlementReceived: 20n,
        maximumFeeBudgetStroops: 3n,
        maximumFeeBudgetCostSettlement: 1n,
        grossSettlementProfit: 10n,
        conservativeProfitAfterMaximumFees: 9n,
        actualFeeStroops: null,
        estimatedActualFeeCostSettlement: null,
        estimatedNetProfitAfterActualFees: null,
      },
    });
    const rejected = store.createCycle({
      id: "newer-rejected",
      networkFingerprint: "n",
      sourceAccount: "s",
      plan: plan(),
    });
    store.transitionCycle(rejected.id, "PolicyRejected");

    expect(store.latestConfirmedCycle("n", "s")?.id).toBe("confirmed");

    let exposed = store.createCycle({
      id: "exposed",
      networkFingerprint: "n",
      sourceAccount: "s",
      plan: plan(),
    });
    exposed = store.transitionCycle(exposed.id, "Buying");
    store.transitionCycle(exposed.id, "ManualIntervention");
    const laterRejected = store.createCycle({
      id: "later-rejected",
      networkFingerprint: "n",
      sourceAccount: "s",
      plan: plan(),
    });
    store.transitionCycle(laterRejected.id, "PolicyRejected");

    expect(store.latestManualInterventionCycle("n", "s")?.id).toBe("exposed");
    store.close();
  });

  it("fails closed when durable financial JSON is incomplete", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-store-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const store = new RedemptionSqliteStore(path);
    store.createCycle({
      id: "corrupt",
      networkFingerprint: "n",
      sourceAccount: "s",
      plan: plan(),
    });
    store.close();

    const database = new Database(path);
    database
      .prepare("UPDATE redemption_cycles SET plan_json = ? WHERE id = ?")
      .run("{}", "corrupt");
    database.close();

    const reopened = new RedemptionSqliteStore(path);
    expect(() => reopened.getCycle("corrupt")).toThrow(/persisted redemption cycle plan/);
    reopened.close();
  });
});
