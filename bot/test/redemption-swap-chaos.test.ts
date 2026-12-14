import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import type { RedemptionCyclePlan } from "../src/redemption/domain/cycle.js";
import type {
  PreparedSwap,
  SwapExecutor,
  SwapQuote,
  SwapResolutionInput,
} from "../src/redemption/ports/swap-executor.js";
import type { DurableExecutionCheckpoint } from "../src/redemption/services/fault-injection.js";
import { SimulatedProcessCrash } from "../src/redemption/services/fault-injection.js";
import { SwapExecutionService } from "../src/redemption/services/swap-execution-service.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function quote(): SwapQuote {
  return {
    leg: "buy-star-usd",
    kind: "direct",
    inputToken: "settlement",
    outputToken: "starUSD",
    amountIn: 10n,
    quotedAmountOut: 11n,
    minimumAmountOut: 10n,
    route: [
      {
        poolId: "pool",
        poolHash: "11".repeat(32),
        tokenIn: "settlement",
        tokenOut: "starUSD",
      },
    ],
    swapChainXdr: null,
    quotedAt: new Date().toISOString(),
  };
}

function plan(buyQuote: SwapQuote): RedemptionCyclePlan {
  return {
    redemptionAmount: 10n,
    settlementInput: 10n,
    expectedCollateral: 50n,
    buyQuote,
    initialSellQuote: {
      ...buyQuote,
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
    plannedAt: new Date().toISOString(),
  };
}

class CrashSwapExecutor implements SwapExecutor {
  readonly sourceAccount = Keypair.random().publicKey();
  submitCalls = 0;
  accepted = false;

  async getNativeBalance(): Promise<bigint> {
    return 1_000n;
  }
  async getTokenBalance(): Promise<bigint> {
    return 1_000n;
  }
  async quoteDirect(): Promise<SwapQuote> {
    throw new Error("not used");
  }
  async quoteChained(): Promise<SwapQuote> {
    throw new Error("not used");
  }
  async verifyCompatibility(): Promise<void> {}
  async prepare(value: SwapQuote): Promise<PreparedSwap> {
    return {
      quote: value,
      simulationLedger: 1n,
      simulationResultJson: "{}",
      projectedAmountOut: 11n,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: BigInt(Math.floor(Date.now() / 1_000) + 120),
      inclusionFee: 100n,
      resourceFee: 900n,
      totalFee: 1_000n,
      internal: null,
    };
  }
  async sign() {
    return { envelopeXdr: "AAAA", transactionHash: "ab".repeat(32) };
  }
  async submit(_envelope: string, hash: string) {
    this.submitCalls += 1;
    this.accepted = true;
    return { status: "PENDING" as const, hash, latestLedger: 2n, responseJson: "{}" };
  }
  async resolveOnce(_attempt: SwapResolutionInput) {
    if (!this.accepted) return { status: "expired-unobserved" as const };
    return {
      status: "confirmed" as const,
      ledger: 2n,
      amountOut: 11n,
      actualFeeStroops: 500n,
    };
  }
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "lucent-swap-chaos-"));
  directories.push(directory);
  const store = new RedemptionSqliteStore(join(directory, "state.sqlite"));
  const executor = new CrashSwapExecutor();
  const buyQuote = quote();
  let cycle = store.createCycle({
    id: "cycle",
    networkFingerprint: "network",
    sourceAccount: executor.sourceAccount,
    plan: plan(buyQuote),
  });
  cycle = store.transitionCycle(cycle.id, "Buying");
  const service = new SwapExecutionService("network", executor, store, {
    submitEnabled: true,
    maximumTransactionFee: 1_000n,
    transactionTimeoutSeconds: 1,
    confirmationPollMs: 1,
  });
  return { buyQuote, cycle, executor, store, service };
}

const checkpoints = [
  "swap-created",
  "swap-simulating",
  "swap-simulated",
  "swap-signed",
  "swap-send-started",
  "swap-network-accepted",
  "swap-submitted",
  "swap-confirmed",
] as const satisfies readonly DurableExecutionCheckpoint[];

describe("swap durable-boundary chaos recovery", () => {
  for (const checkpoint of checkpoints) {
    it(`recovers safely after ${checkpoint}`, async () => {
      const { buyQuote, cycle, executor, store, service } = setup();
      await expect(
        service.run(cycle.id, cycle.buyAttemptId, buyQuote, undefined, {
          afterDurableCheckpoint(current) {
            if (current === checkpoint) throw new SimulatedProcessCrash(current);
          },
        }),
      ).rejects.toThrow(SimulatedProcessCrash);

      const restarted = new SwapExecutionService("network", executor, store, {
        submitEnabled: true,
        maximumTransactionFee: 1_000n,
        transactionTimeoutSeconds: 1,
        confirmationPollMs: 1,
      });
      const recovered = await restarted.run(cycle.id, cycle.buyAttemptId, buyQuote);
      const expectedState = ["swap-created", "swap-simulating", "swap-simulated"].includes(
        checkpoint,
      )
        ? "Abandoned"
        : checkpoint === "swap-send-started"
          ? "ExpiredUnobserved"
          : "Confirmed";
      expect(recovered.attempt.state).toBe(expectedState);
      expect(executor.submitCalls).toBeLessThanOrEqual(1);
      if (expectedState === "Confirmed") expect(recovered.attempt.actualFeeStroops).toBe(500n);
      store.close();
    });
  }
});
