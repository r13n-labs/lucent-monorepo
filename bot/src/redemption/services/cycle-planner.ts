import type { AutomaticSizingConfig, RedemptionAppConfig } from "../config/schema.js";
import { U32_MAX } from "../domain/batching.js";
import {
  type RedemptionCyclePlan,
  evaluateCycleEconomics,
  feeStroopsToSettlement,
} from "../domain/cycle.js";
import {
  type SizingEvidence,
  assertFreshQuote,
  candidateAmounts,
  cycleExecutionLimits,
  findFundingQuote,
  meetsProfitMargin,
  rateDeteriorationExceeded,
  sizingPolicyRecord,
} from "../domain/sizing.js";
import type { RedemptionReader } from "../ports/redemption-reader.js";
import type { SwapExecutor, SwapQuote } from "../ports/swap-executor.js";
import { redemptionExecutionBlockers } from "./readiness.js";

export type CycleQuoteReader = Pick<
  SwapExecutor,
  "getNativeBalance" | "getTokenBalance" | "quoteDirect" | "quoteChained" | "verifyCompatibility"
>;
export type CyclePlannerOptions = {
  transactionCount: 1 | 3;
  spentSince(since: string, excludeCycleId?: string): bigint;
};

export type RedemptionCycleDecision = {
  ready: boolean;
  blockers: string[];
  settlementBalance: bigint;
  signerNativeBalance: bigint;
  plan: RedemptionCyclePlan;
};

export class RedemptionCyclePolicyError extends Error {
  constructor(
    message: string,
    readonly blockers: readonly string[],
  ) {
    super(message);
    this.name = "RedemptionCyclePolicyError";
  }
}

function buyInputWithBuffer(amount: bigint, bufferBps: bigint): bigint {
  return (amount * (10_000n + bufferBps) + 9_999n) / 10_000n;
}

export class RedemptionCyclePlanner {
  latestSizingDecision: SizingEvidence | null = null;
  constructor(
    private readonly config: RedemptionAppConfig,
    private readonly reader: RedemptionReader,
    private readonly swapExecutor: CycleQuoteReader,
    private readonly options: CyclePlannerOptions,
  ) {
    if (!config.runtime.aquarius) throw new Error("Aquarius cycle configuration is unavailable");
  }

  async plan(maxIterations = U32_MAX): Promise<RedemptionCycleDecision> {
    const policy = this.config.runtime.aquarius?.sizing;
    if (!policy) return this.planAmount(this.config.runtime.amount, { maxIterations });
    const evidence: SizingEvidence = {
      mode: "automatic",
      evaluatedAt: new Date().toISOString(),
      policy: sizingPolicyRecord(policy),
      executionLimits: cycleExecutionLimits(this.config),
      candidates: [],
      selectedAmount: null,
      reason: "no eligible candidate",
    };
    this.latestSizingDecision = evidence;
    const deadline = Date.now() + policy.timeoutMs;
    let best: RedemptionCycleDecision | null = null;
    let reference: RedemptionCyclePlan | null = null;
    const amounts = candidateAmounts(
      policy.minimumAmount,
      policy.maximumAmount,
      policy.maximumCandidates,
    );
    const evaluations: PromiseSettledResult<RedemptionCycleDecision>[] = [];
    // Bound read concurrency while keeping comparisons and tie-breaking in amount order.
    for (let offset = 0; offset < amounts.length; offset += 3) {
      if (Date.now() > deadline) break;
      evaluations.push(
        ...(await Promise.allSettled(
          amounts
            .slice(offset, offset + 3)
            .map((amount) =>
              this.planAmount(amount, { policy, evaluationDeadline: deadline, maxIterations }),
            ),
        )),
      );
    }
    for (const [index, evaluation] of evaluations.entries()) {
      const amount = amounts[index];
      if (amount === undefined) throw new Error("missing sizing candidate");
      try {
        if (evaluation.status === "rejected") throw evaluation.reason;
        const decision = evaluation.value;
        const plan = decision.plan;
        reference ??= plan;
        if (
          rateDeteriorationExceeded(
            plan.buyQuote,
            reference.buyQuote,
            policy.maximumPriceImpactBps,
          ) ||
          rateDeteriorationExceeded(
            plan.initialSellQuote,
            reference.initialSellQuote,
            policy.maximumPriceImpactBps,
          )
        ) {
          decision.blockers.push(
            "effective exchange rate deteriorates beyond the small-quote impact limit",
          );
        }
        if (Date.now() > deadline) decision.blockers.push("sizing evaluation deadline exceeded");
        decision.ready = decision.blockers.length === 0;
        evidence.candidates.push({
          amount: amount.toString(),
          settlementInput: plan.settlementInput.toString(),
          collateral: plan.expectedCollateral.toString(),
          saleMinimum: plan.worstCaseSettlementOutput.toString(),
          feeReserve: plan.maximumFeeReserveSettlement.toString(),
          estimatedNetProfit: plan.worstCaseProfit.toString(),
          estimatedNetMarginBps: (
            (plan.worstCaseProfit * 10000n) /
            plan.settlementInput
          ).toString(),
          blockers: decision.blockers,
        });
        if (decision.ready && (!best || plan.worstCaseProfit > best.plan.worstCaseProfit))
          best = decision;
      } catch (error) {
        evidence.candidates.push({
          amount: amount.toString(),
          settlementInput: null,
          collateral: null,
          saleMinimum: null,
          feeReserve: null,
          estimatedNetProfit: null,
          estimatedNetMarginBps: null,
          blockers: [error instanceof Error ? error.message : "candidate evaluation failed"],
        });
        // Without a valid smallest-size quote there is no trustworthy impact reference.
        if (!reference) break;
      }
    }
    if (best) {
      const ttl = this.config.runtime.aquarius?.quoteTtlMs ?? 0;
      try {
        assertFreshQuote(best.plan.buyQuote, ttl);
        assertFreshQuote(best.plan.initialSellQuote, ttl);
        if (reference) {
          assertFreshQuote(reference.buyQuote, ttl);
          assertFreshQuote(reference.initialSellQuote, ttl);
        }
        if (Date.now() > deadline) throw new Error("sizing evaluation deadline exceeded");
      } catch (error) {
        evidence.reason = error instanceof Error ? error.message : "selected quotes expired";
        throw new RedemptionCyclePolicyError(evidence.reason, [evidence.reason]);
      }
      evidence.selectedAmount = best.plan.redemptionAmount.toString();
      evidence.reason =
        "highest estimated net profit among eligible evaluated candidates; ties choose smaller amount";
      best.plan.sizing = evidence;
      return best;
    }
    throw new RedemptionCyclePolicyError("no profitable redemption size qualifies", [
      ...new Set(evidence.candidates.flatMap((candidate) => candidate.blockers)),
    ]);
  }

  async planAmount(
    amount: bigint,
    {
      policy,
      persistedBuy,
      excludeCycleId,
      evaluationDeadline,
      maxIterations = U32_MAX,
    }: {
      policy?: AutomaticSizingConfig;
      persistedBuy?: SwapQuote;
      excludeCycleId?: string;
      evaluationDeadline?: number;
      maxIterations?: number;
    } = {},
  ): Promise<RedemptionCycleDecision> {
    const aquarius = this.config.runtime.aquarius;
    if (!aquarius) throw new Error("Aquarius cycle configuration is unavailable");
    const deadline = Math.min(
      evaluationDeadline ?? Number.POSITIVE_INFINITY,
      Date.now() + (policy?.timeoutMs ?? 120000),
      Date.now() + this.config.runtime.maxSnapshotAgeMs,
    );
    const snapshot = await this.reader.readSnapshot(amount, maxIterations, deadline);
    if (Date.now() > deadline) throw new Error("candidate quote deadline exceeded");
    const blockers = redemptionExecutionBlockers(snapshot, this.config.runtime.maximumFee);
    const observedAtMs = Date.parse(snapshot.observedAt);
    if (!Number.isFinite(observedAtMs)) {
      blockers.push("redemption snapshot has an invalid observation time");
    } else if (observedAtMs > Date.now() + 5_000) {
      blockers.push("redemption snapshot observation time is in the future");
    }
    if (!snapshot.projection || snapshot.projection.collateralSent <= 0n) {
      blockers.push("redemption has no positive collateral projection");
    }
    const expectedCollateral = snapshot.projection?.collateralSent ?? 0n;
    let settlementInput = buyInputWithBuffer(amount, aquarius.buyBufferBps);
    const directQuote = async (input: bigint): Promise<SwapQuote> => {
      if (Date.now() > deadline) throw new Error("candidate quote deadline exceeded");
      const quote = await this.swapExecutor.quoteDirect({
        leg: "buy-star-usd",
        inputToken: aquarius.settlementAssetSac,
        outputToken: this.config.deployment.starUsd.sac,
        amountIn: input,
        slippageBps: aquarius.buySlippageBps,
        poolId: aquarius.buyPoolId,
        poolHash: aquarius.buyPoolHash,
      });
      assertFreshQuote(quote, aquarius.quoteTtlMs);
      return quote;
    };
    let funding: Promise<SwapQuote>;
    if (policy) {
      const balance = await this.swapExecutor.getTokenBalance(aquarius.settlementAssetSac);
      const since = new Date(Date.now() - 86400000).toISOString();
      const spend = this.options.spentSince(since, excludeCycleId);
      const caps = [
        policy.maximumSettlementInput,
        balance - aquarius.minimumSettlementReserveBaseUnits,
        policy.dailySpendLimit - spend,
      ];
      const cap = caps.reduce((a, b) => (a < b ? a : b));
      if (amount < policy.minimumAmount || amount > policy.maximumAmount)
        blockers.push("redemption amount outside sizing limits");
      if (snapshot.projection?.redeemedDebt !== amount)
        blockers.push("candidate cannot be fully redeemed");
      if (persistedBuy) {
        if (persistedBuy.amountIn > cap)
          blockers.push("persisted buy exceeds remaining settlement budget");
        funding = directQuote(persistedBuy.amountIn);
      } else {
        funding = findFundingQuote(amount, cap, policy.maximumBuyQuotes, directQuote);
      }
    } else {
      funding = directQuote(settlementInput);
    }
    const [buyQuote, sellQuote, settlementBalanceResult, signerNativeBalanceResult] =
      await Promise.all([
        funding,
        expectedCollateral > 0n
          ? this.swapExecutor.quoteChained({
              leg: "sell-collateral",
              inputToken: this.config.deployment.nativeXlmSac,
              outputToken: aquarius.settlementAssetSac,
              amountIn: expectedCollateral,
              slippageBps: aquarius.sellSlippageBps,
            })
          : Promise.resolve<SwapQuote>({
              leg: "sell-collateral",
              kind: "chained",
              inputToken: this.config.deployment.nativeXlmSac,
              outputToken: aquarius.settlementAssetSac,
              amountIn: 1n,
              quotedAmountOut: 0n,
              minimumAmountOut: 0n,
              route: [],
              swapChainXdr: null,
              quotedAt: new Date().toISOString(),
            }),
        settleBalance(this.swapExecutor.getTokenBalance(aquarius.settlementAssetSac)),
        settleBalance(this.swapExecutor.getNativeBalance()),
      ]);
    settlementInput = buyQuote.amountIn;
    if (Date.now() > deadline) blockers.push("candidate quote deadline exceeded");
    if (policy) {
      assertFreshQuote(buyQuote, aquarius.quoteTtlMs);
      assertFreshQuote(sellQuote, aquarius.quoteTtlMs);
      if ((buyQuote.quotedAmountOut - amount) * 10000n > amount * policy.maximumExcessStarUsdBps) {
        blockers.push("buy quote leaves excessive starUSD inventory");
      }
      if (persistedBuy && buyQuote.minimumAmountOut < persistedBuy.minimumAmountOut) {
        blockers.push("fresh buy quote no longer meets the persisted minimum");
      }
    }
    if (
      Number.isFinite(observedAtMs) &&
      Date.now() - observedAtMs > this.config.runtime.maxSnapshotAgeMs
    ) {
      blockers.push("redemption snapshot became stale while planning the cycle");
    }
    const settlementBalance = settlementBalanceResult.value;
    const signerNativeBalance = signerNativeBalanceResult.value;
    if (settlementBalanceResult.error) {
      blockers.push(`settlement balance is unavailable: ${settlementBalanceResult.error}`);
    }
    const requiredSettlement = settlementInput + aquarius.minimumSettlementReserveBaseUnits;
    if (settlementBalance < requiredSettlement) {
      blockers.push(
        `settlement balance ${settlementBalance} is below required ${requiredSettlement} including reserve`,
      );
    }
    if (signerNativeBalanceResult.error) {
      blockers.push(`signer XLM balance is unavailable: ${signerNativeBalanceResult.error}`);
    }
    const requiredSignerNativeBalance =
      this.config.runtime.minimumSignerBalanceStroops +
      this.config.runtime.maximumTransactionFeeStroops * BigInt(this.options.transactionCount);
    if (signerNativeBalance < requiredSignerNativeBalance) {
      blockers.push(
        `signer XLM balance ${signerNativeBalance} is below required ${requiredSignerNativeBalance} including transaction fee caps`,
      );
    }
    if (
      buyQuote.inputToken !== aquarius.settlementAssetSac ||
      buyQuote.outputToken !== this.config.deployment.starUsd.sac
    ) {
      blockers.push("buy quote returned unexpected assets");
    }
    if (
      sellQuote.inputToken !== this.config.deployment.nativeXlmSac ||
      sellQuote.outputToken !== aquarius.settlementAssetSac
    ) {
      blockers.push("sell quote returned unexpected assets");
    }
    await Promise.all([
      ...(buyQuote.route.length > 0 ? [this.swapExecutor.verifyCompatibility(buyQuote)] : []),
      ...(sellQuote.route.length > 0 ? [this.swapExecutor.verifyCompatibility(sellQuote)] : []),
    ]);
    const economics = evaluateCycleEconomics({
      settlementInput,
      redemptionAmount: amount,
      buyQuote,
      sellQuote,
      maximumFeePerTransactionStroops: this.config.runtime.maximumTransactionFeeStroops,
      minimumProfitBaseUnits: aquarius.minimumProfitBaseUnits,
      transactionCount: this.options.transactionCount,
    });
    if (policy) {
      economics.plan.maximumFeeReserveSettlement = feeStroopsToSettlement(
        this.config.runtime.maximumTransactionFeeStroops * BigInt(this.options.transactionCount),
        sellQuote.amountIn,
        sellQuote.quotedAmountOut,
      );
      economics.plan.worstCaseProfit =
        sellQuote.minimumAmountOut - settlementInput - economics.plan.maximumFeeReserveSettlement;
      if (economics.plan.worstCaseProfit < aquarius.minimumProfitBaseUnits)
        blockers.push("profit after fee reserve is below minimum");
      assertFreshQuote(buyQuote, aquarius.quoteTtlMs);
      assertFreshQuote(sellQuote, aquarius.quoteTtlMs);
      if (Date.now() - observedAtMs > this.config.runtime.maxSnapshotAgeMs)
        blockers.push("redemption snapshot became stale during compatibility verification");
    }
    blockers.push(...economics.blockers);
    if (
      policy &&
      !meetsProfitMargin(economics.plan.worstCaseProfit, settlementInput, policy.minimumProfitBps)
    ) {
      blockers.push("estimated net profit is below the minimum margin on settlement spent");
    }
    return {
      ready: blockers.length === 0,
      blockers: [...new Set(blockers)],
      settlementBalance,
      signerNativeBalance,
      plan: {
        ...economics.plan,
        maxIterations: snapshot.projection?.iterations || 1,
        activeSellQuote: null,
        plannedAt: new Date().toISOString(),
      },
    };
  }
}

async function settleBalance(
  balance: Promise<bigint>,
): Promise<{ value: bigint; error: string | null }> {
  try {
    return { value: await balance, error: null };
  } catch (error) {
    return {
      value: 0n,
      error:
        (error instanceof Error ? error.message : String(error)).split("\n")[0] ??
        "unknown balance error",
    };
  }
}
