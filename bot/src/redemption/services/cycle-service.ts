import { randomUUID } from "node:crypto";

import type { RedemptionAppConfig } from "../config/schema.js";
import { type RedemptionCycle, feeStroopsToSettlement } from "../domain/cycle.js";
import {
  type SizingEvidence,
  assertFreshQuote,
  cycleExecutionLimits,
  meetsProfitMargin,
  rateDeteriorationExceeded,
  sizingPolicyFromRecord,
  sizingPolicyRecord,
} from "../domain/sizing.js";
import type { RedemptionReader } from "../ports/redemption-reader.js";
import type { SwapExecutor } from "../ports/swap-executor.js";
import type { RedemptionSqliteStore } from "../storage/sqlite-store.js";
import {
  type RedemptionCycleDecision,
  RedemptionCyclePlanner,
  RedemptionCyclePolicyError,
} from "./cycle-planner.js";
import type { RedemptionExecutionHooks, RedemptionExecutionOutcome } from "./execution-service.js";
import type { DurableExecutionHooks } from "./fault-injection.js";
export { RedemptionCyclePolicyError, type RedemptionCycleDecision } from "./cycle-planner.js";
import type { SwapExecutionService } from "./swap-execution-service.js";

export type CycleRedemptionRunner = {
  readonly networkFingerprint: string;
  readonly sourceAccount: string;
  run(
    hooks?: RedemptionExecutionHooks,
    attemptId?: string,
    amount?: bigint,
  ): Promise<RedemptionExecutionOutcome>;
};

export type RedemptionCycleRunOptions = DurableExecutionHooks & {
  submitEnabled: boolean;
  onEvent?(event: Record<string, unknown>): void;
  cycleId?: string;
  authorizeFirstSubmission?(): Promise<void> | void;
  allowNextLeg?(state: "Bought" | "Redeemed"): Promise<void> | void;
  allowTransaction?(leg: "buy" | "redeem" | "sell"): Promise<void> | void;
};

export class RedemptionCycleService {
  readonly networkFingerprint: string;
  readonly sourceAccount: string;
  private readonly planner: RedemptionCyclePlanner;
  get latestSizingDecision(): SizingEvidence | null {
    return this.planner.latestSizingDecision;
  }

  constructor(
    private readonly config: RedemptionAppConfig,
    private readonly reader: RedemptionReader,
    private readonly swapExecutor: SwapExecutor,
    private readonly swapExecution: SwapExecutionService,
    private readonly redemptionExecution: CycleRedemptionRunner,
    private readonly store: RedemptionSqliteStore,
  ) {
    if (!config.runtime.aquarius) throw new Error("Aquarius cycle configuration is unavailable");
    if (
      !swapExecutor.sourceAccount ||
      swapExecutor.sourceAccount !== redemptionExecution.sourceAccount
    ) {
      throw new Error("swap and redemption legs must use the same source account");
    }
    if (swapExecution.sourceAccount !== redemptionExecution.sourceAccount) {
      throw new Error("swap execution service uses a different source account");
    }
    this.networkFingerprint = redemptionExecution.networkFingerprint;
    this.sourceAccount = redemptionExecution.sourceAccount;
    this.planner = new RedemptionCyclePlanner(config, reader, swapExecutor, {
      transactionCount: 3,
      spentSince: (since, excludeCycleId) =>
        store.cycleSpendSince(this.sourceAccount, since, excludeCycleId),
    });
  }

  plan(): Promise<RedemptionCycleDecision> {
    return this.planner.plan();
  }

  async run(options: RedemptionCycleRunOptions): Promise<RedemptionCycle> {
    const durableHooks: DurableExecutionHooks = {
      afterDurableCheckpoint: async (checkpoint) => {
        options.onEvent?.({
          event: checkpoint,
          cycleId: cycle?.id ?? null,
          sourceAccount: this.sourceAccount,
          transactions: cycle
            ? {
                buy: this.store.getSwap(cycle.buyAttemptId)?.transactionHash ?? null,
                redeem: this.store.get(cycle.redemptionAttemptId)?.transactionHash ?? null,
                sell: this.store.getSwap(cycle.sellAttemptId)?.transactionHash ?? null,
              }
            : null,
        });
        await options.afterDurableCheckpoint?.(checkpoint);
      },
    };
    const active = this.store.listActiveCycles(this.networkFingerprint, this.sourceAccount);
    if (active.length > 1) throw new Error("multiple active redemption cycles require repair");
    const requested = options.cycleId ? this.store.getCycle(options.cycleId) : null;
    if (
      requested &&
      (requested.networkFingerprint !== this.networkFingerprint ||
        requested.sourceAccount !== this.sourceAccount)
    ) {
      throw new Error(`redemption cycle ${requested.id} does not match this execution identity`);
    }
    if (active[0] && requested && active[0].id !== requested.id) {
      throw new Error(`active redemption cycle ${active[0].id} must be recovered first`);
    }
    if (requested?.completedAt) return requested;
    let cycle = active[0] ?? requested ?? undefined;
    if (cycle && !options.submitEnabled) {
      throw new RedemptionCyclePolicyError(
        `simulation mode cannot mutate active cycle ${cycle.id}`,
        ["an active redemption cycle must be recovered by an execution-enabled process"],
      );
    }
    if (!cycle) {
      const exposed = options.submitEnabled
        ? this.store.latestManualInterventionCycle(this.networkFingerprint, this.sourceAccount)
        : null;
      if (exposed) {
        throw new RedemptionCyclePolicyError(
          `cycle ${exposed.id} requires manual intervention before new capital can be committed`,
          ["an earlier redemption cycle has unresolved inventory exposure"],
        );
      }
      options.onEvent?.({ event: "opportunity-evaluation-started" });
      let decision: RedemptionCycleDecision;
      try {
        decision = await this.plan();
      } finally {
        if (this.latestSizingDecision)
          options.onEvent?.({ event: "sizing-decision", decision: this.latestSizingDecision });
      }
      cycle = this.store.createCycle({
        id: options.cycleId ?? randomUUID(),
        networkFingerprint: this.networkFingerprint,
        sourceAccount: this.sourceAccount,
        plan: decision.plan,
      });
      if (!decision.ready) {
        return this.store.transitionCycle(cycle.id, "PolicyRejected", {
          errorClassification: "cycle_policy_rejected",
          errorMessage: decision.blockers.join("; "),
        });
      }
      if (!options.submitEnabled) {
        return this.store.transitionCycle(cycle.id, "SimulationOnly", {
          errorClassification: "simulation_only",
          errorMessage: "full-cycle submission deadman switch remained disabled",
        });
      }
    }

    while (!cycle.completedAt) {
      switch (cycle.state) {
        case "Created":
          cycle = this.store.transitionCycle(cycle.id, "Buying");
          await durableHooks.afterDurableCheckpoint?.("cycle-buying");
          break;
        case "Buying": {
          const buyingCycle = cycle;
          if (!this.store.getSwap(cycle.buyAttemptId)) await options.allowTransaction?.("buy");
          const outcome = await this.swapExecution.run(
            cycle.id,
            cycle.buyAttemptId,
            cycle.plan.buyQuote,
            async () => {
              if (buyingCycle.plan.sizing) {
                const policy = sizingPolicyFromRecord(buyingCycle.plan.sizing.policy);
                if (!this.config.runtime.aquarius?.sizing)
                  throw new RedemptionCyclePolicyError(
                    "automatic sizing policy missing before buy",
                    ["restore the persisted sizing policy or abandon the unsigned attempt"],
                  );
                if (
                  JSON.stringify(cycleExecutionLimits(this.config)) !==
                  JSON.stringify(buyingCycle.plan.sizing.executionLimits)
                ) {
                  throw new RedemptionCyclePolicyError("execution limits changed before buy", [
                    "replan the unsigned cycle under the new limits",
                  ]);
                }
                if (
                  JSON.stringify(sizingPolicyRecord(this.config.runtime.aquarius.sizing)) !==
                  JSON.stringify(buyingCycle.plan.sizing.policy)
                ) {
                  throw new RedemptionCyclePolicyError("sizing policy changed before buy", [
                    "restart with the approved sizing policy",
                  ]);
                }
                const [refreshed, reference] = await Promise.all([
                  this.planner.planAmount(buyingCycle.plan.redemptionAmount, {
                    policy,
                    persistedBuy: buyingCycle.plan.buyQuote,
                    excludeCycleId: buyingCycle.id,
                  }),
                  this.planner.planAmount(policy.minimumAmount, {
                    policy,
                    excludeCycleId: buyingCycle.id,
                  }),
                ]);
                const ttl = this.config.runtime.aquarius?.quoteTtlMs ?? 0;
                assertFreshQuote(refreshed.plan.buyQuote, ttl);
                assertFreshQuote(refreshed.plan.initialSellQuote, ttl);
                assertFreshQuote(buyingCycle.plan.buyQuote, ttl);
                if (
                  rateDeteriorationExceeded(
                    refreshed.plan.buyQuote,
                    reference.plan.buyQuote,
                    policy.maximumPriceImpactBps,
                  ) ||
                  rateDeteriorationExceeded(
                    refreshed.plan.initialSellQuote,
                    reference.plan.initialSellQuote,
                    policy.maximumPriceImpactBps,
                  )
                ) {
                  refreshed.blockers.push(
                    "fresh execution quotes exceed the exchange-rate impact limit",
                  );
                }
                if (refreshed.blockers.length)
                  throw new RedemptionCyclePolicyError(
                    "opportunity changed before buy signature",
                    refreshed.blockers,
                  );
              }
              await options.allowTransaction?.("buy");
              await options.authorizeFirstSubmission?.();
            },
            durableHooks,
          );
          options.onEvent?.({
            event: "leg-outcome",
            cycleId: cycle.id,
            attemptId: outcome.attempt.id,
            state: outcome.attempt.state,
            transactionHash: outcome.attempt.transactionHash,
          });
          if (outcome.attempt.state === "Confirmed" && outcome.attempt.amountOut !== null) {
            if (outcome.attempt.amountOut < cycle.plan.redemptionAmount) {
              return this.#manual(
                cycle,
                "buy_output_shortfall",
                "confirmed buy did not fund redemption",
              );
            }
            cycle = this.store.transitionCycle(cycle.id, "Bought");
            await durableHooks.afterDurableCheckpoint?.("cycle-bought");
            break;
          }
          if (
            ["Failed", "ExpiredUnobserved", "Abandoned", "SimulationRejected"].includes(
              outcome.attempt.state,
            )
          ) {
            return this.store.transitionCycle(cycle.id, "Failed", {
              errorClassification: "buy_not_confirmed",
              errorMessage: `buy attempt ended in ${outcome.attempt.state}`,
            });
          }
          return this.#manual(
            cycle,
            "buy_ambiguous",
            `buy attempt ended in ${outcome.attempt.state}`,
          );
        }
        case "Bought":
          await options.allowNextLeg?.("Bought");
          cycle = this.store.transitionCycle(cycle.id, "Redeeming");
          await durableHooks.afterDurableCheckpoint?.("cycle-redeeming");
          break;
        case "Redeeming": {
          if (!this.store.get(cycle.redemptionAttemptId)) {
            await options.allowTransaction?.("redeem");
          }
          const outcome = await this.redemptionExecution.run(
            durableHooks,
            cycle.redemptionAttemptId,
            cycle.plan.redemptionAmount,
          );
          options.onEvent?.({
            event: "leg-outcome",
            cycleId: cycle.id,
            attemptId: outcome.attempt.id,
            state: outcome.attempt.state,
            transactionHash: outcome.attempt.transactionHash,
          });
          if (outcome.attempt.state !== "Confirmed" || !outcome.attempt.result) {
            return this.#manual(
              cycle,
              "redemption_not_confirmed",
              `redemption attempt ended in ${outcome.attempt.state}`,
            );
          }
          if (outcome.attempt.result.collateralSent <= 0n) {
            return this.#manual(
              cycle,
              "redemption_output_missing",
              "redemption returned no collateral",
            );
          }
          cycle = this.store.transitionCycle(cycle.id, "Redeemed");
          await durableHooks.afterDurableCheckpoint?.("cycle-redeemed");
          break;
        }
        case "Redeemed": {
          await options.allowNextLeg?.("Redeemed");
          const redemption = this.store.get(cycle.redemptionAttemptId);
          const collateral = redemption?.result?.collateralSent;
          const aquarius = this.config.runtime.aquarius;
          if (!collateral || !aquarius) {
            return this.#manual(
              cycle,
              "redemption_result_missing",
              "confirmed redemption result is unavailable",
            );
          }
          const sellQuote = await this.swapExecutor.quoteChained({
            leg: "sell-collateral",
            inputToken: this.config.deployment.nativeXlmSac,
            outputToken: aquarius.settlementAssetSac,
            amountIn: collateral,
            slippageBps: aquarius.sellSlippageBps,
          });
          await this.swapExecutor.verifyCompatibility(sellQuote);
          const buy = this.store.getSwap(cycle.buyAttemptId);
          if (!buy || buy.totalFee === null || redemption.totalFee === null) {
            return this.#manual(
              cycle,
              "fee_evidence_missing",
              "completed buy or redemption is missing its persisted fee budget",
            );
          }
          const alreadyKnownFees = buy.totalFee + redemption.totalFee;
          const feeReserve = feeStroopsToSettlement(
            alreadyKnownFees + this.config.runtime.maximumTransactionFeeStroops,
            sellQuote.amountIn,
            sellQuote.minimumAmountOut,
          );
          const worstProfit = sellQuote.minimumAmountOut - cycle.plan.settlementInput - feeReserve;
          const sizingPolicy = cycle.plan.sizing
            ? sizingPolicyFromRecord(cycle.plan.sizing.policy)
            : null;
          if (
            worstProfit < aquarius.minimumProfitBaseUnits ||
            (sizingPolicy &&
              !meetsProfitMargin(
                worstProfit,
                cycle.plan.settlementInput,
                sizingPolicy.minimumProfitBps,
              ))
          ) {
            return this.#manual(
              cycle,
              "sell_no_longer_profitable",
              `fresh sell worst-case profit ${worstProfit} is below minimum ${aquarius.minimumProfitBaseUnits}`,
            );
          }
          cycle = this.store.transitionCycle(cycle.id, "Selling", {
            plan: {
              ...cycle.plan,
              activeSellQuote: sellQuote,
              maximumFeeReserveSettlement: feeReserve,
              worstCaseSettlementOutput: sellQuote.minimumAmountOut,
              worstCaseProfit: worstProfit,
            },
          });
          await durableHooks.afterDurableCheckpoint?.("cycle-selling");
          break;
        }
        case "Selling": {
          const sellQuote = cycle.plan.activeSellQuote;
          if (!sellQuote) {
            return this.#manual(
              cycle,
              "sell_quote_missing",
              "cycle has no persisted active sell quote",
            );
          }
          if (!this.store.getSwap(cycle.sellAttemptId)) await options.allowTransaction?.("sell");
          const outcome = await this.swapExecution.run(
            cycle.id,
            cycle.sellAttemptId,
            sellQuote,
            undefined,
            durableHooks,
          );
          options.onEvent?.({
            event: "leg-outcome",
            cycleId: cycle.id,
            attemptId: outcome.attempt.id,
            state: outcome.attempt.state,
            transactionHash: outcome.attempt.transactionHash,
          });
          if (outcome.attempt.state !== "Confirmed" || outcome.attempt.amountOut === null) {
            return this.#manual(
              cycle,
              "sell_not_confirmed",
              `sell attempt ended in ${outcome.attempt.state}`,
            );
          }
          const buy = this.store.getSwap(cycle.buyAttemptId);
          const redemption = this.store.get(cycle.redemptionAttemptId);
          if (
            !buy?.amountOut ||
            buy.totalFee === null ||
            !redemption?.result ||
            redemption.totalFee === null ||
            outcome.attempt.totalFee === null
          ) {
            return this.#manual(
              cycle,
              "cycle_result_missing",
              "confirmed leg result or persisted fee budget is unavailable",
            );
          }
          const maximumFeeBudgetStroops =
            buy.totalFee + redemption.totalFee + outcome.attempt.totalFee;
          const maximumFeeBudgetCostSettlement = feeStroopsToSettlement(
            maximumFeeBudgetStroops,
            sellQuote.amountIn,
            outcome.attempt.amountOut,
          );
          const grossSettlementProfit = outcome.attempt.amountOut - cycle.plan.settlementInput;
          const actualFeeStroops =
            buy.actualFeeStroops !== null &&
            redemption.actualFeeStroops !== null &&
            outcome.attempt.actualFeeStroops !== null
              ? buy.actualFeeStroops +
                redemption.actualFeeStroops +
                outcome.attempt.actualFeeStroops
              : null;
          const estimatedActualFeeCostSettlement =
            actualFeeStroops === null
              ? null
              : feeStroopsToSettlement(
                  actualFeeStroops,
                  sellQuote.amountIn,
                  outcome.attempt.amountOut,
                );
          const residual = buy.amountOut - redemption.result.redeemedDebt;
          const excessLimit = cycle.plan.sizing
            ? BigInt(cycle.plan.sizing.policy.maximumExcessStarUsdBps)
            : null;
          const unexpectedInventory =
            excessLimit !== null && residual * 10000n > cycle.plan.redemptionAmount * excessLimit;
          const partialRedemption =
            redemption.result.redeemedDebt !== cycle.plan.redemptionAmount || unexpectedInventory;
          cycle = this.store.transitionCycle(
            cycle.id,
            partialRedemption ? "ManualIntervention" : "Confirmed",
            {
              ...(partialRedemption
                ? {
                    errorClassification: "partial_redemption",
                    errorMessage:
                      "collateral sale completed but partial redemption or excessive starUSD inventory requires reconciliation",
                  }
                : {}),
              result: {
                boughtStarUsd: buy.amountOut,
                redeemedStarUsd: redemption.result.redeemedDebt,
                collateralReceived: redemption.result.collateralSent,
                settlementReceived: outcome.attempt.amountOut,
                maximumFeeBudgetStroops,
                maximumFeeBudgetCostSettlement,
                grossSettlementProfit,
                conservativeProfitAfterMaximumFees:
                  grossSettlementProfit - maximumFeeBudgetCostSettlement,
                actualFeeStroops,
                estimatedActualFeeCostSettlement,
                estimatedNetProfitAfterActualFees:
                  estimatedActualFeeCostSettlement === null
                    ? null
                    : grossSettlementProfit - estimatedActualFeeCostSettlement,
              },
            },
          );
          options.onEvent?.({
            event: "cycle-result",
            cycleId: cycle.id,
            state: cycle.state,
            result: cycle.result,
            residualStarUsd: buy.amountOut - redemption.result.redeemedDebt,
            transactions: {
              buy: buy.transactionHash,
              redeem: redemption.transactionHash,
              sell: outcome.attempt.transactionHash,
            },
          });
          await durableHooks.afterDurableCheckpoint?.("cycle-confirmed");
          break;
        }
        default:
          return cycle;
      }
    }
    return cycle;
  }

  #manual(cycle: RedemptionCycle, classification: string, message: string): RedemptionCycle {
    return this.store.transitionCycle(cycle.id, "ManualIntervention", {
      errorClassification: classification,
      errorMessage: message,
    });
  }
}
