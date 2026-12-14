import { z } from "zod";

import type { AutomaticSizingConfig, RedemptionAppConfig } from "../config/schema.js";
import type { SwapQuote } from "../ports/swap-executor.js";

const unsigned = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,38})$/)
  .refine((value) => BigInt(value) <= (1n << 127n) - 1n);
const signed = z.string().regex(/^-?(0|[1-9][0-9]{0,38})$/);
export const sizingEvidenceSchema = z
  .object({
    mode: z.literal("automatic"),
    evaluatedAt: z.string().datetime(),
    executionLimits: z.object({
      maximumProtocolFee: unsigned,
      maximumTransactionFeeStroops: unsigned,
      minimumProfitBaseUnits: unsigned,
      minimumSignerBalanceStroops: unsigned,
      minimumSettlementReserveBaseUnits: unsigned,
      buySlippageBps: unsigned,
      sellSlippageBps: unsigned,
      quoteTtlMs: z.number().int().positive(),
      maximumSnapshotAgeMs: z.number().int().positive(),
    }),
    policy: z.object({
      minimumAmount: unsigned,
      maximumAmount: unsigned,
      maximumSettlementInput: unsigned,
      dailySpendLimit: unsigned,
      maximumCandidates: z.number().int().min(2).max(16),
      maximumBuyQuotes: z.number().int().min(2).max(12),
      timeoutMs: z.number().int().min(1000).max(120000),
      minimumProfitBps: unsigned,
      maximumPriceImpactBps: unsigned,
      maximumExcessStarUsdBps: unsigned,
    }),
    candidates: z
      .array(
        z.object({
          amount: unsigned,
          settlementInput: unsigned.nullable(),
          collateral: unsigned.nullable(),
          saleMinimum: unsigned.nullable(),
          feeReserve: unsigned.nullable(),
          estimatedNetProfit: signed.nullable(),
          estimatedNetMarginBps: signed.nullable(),
          blockers: z.array(z.string()),
        }),
      )
      .max(16),
    selectedAmount: unsigned.nullable(),
    reason: z.string(),
  })
  .superRefine((value, ctx) => {
    const p = value.policy;
    if (
      BigInt(p.minimumAmount) <= 0n ||
      BigInt(p.maximumAmount) < BigInt(p.minimumAmount) ||
      BigInt(p.maximumSettlementInput) <= 0n ||
      BigInt(p.dailySpendLimit) < BigInt(p.maximumSettlementInput) ||
      BigInt(p.minimumProfitBps) < 1n ||
      BigInt(p.minimumProfitBps) > 10000n ||
      BigInt(p.maximumPriceImpactBps) > 2000n ||
      BigInt(p.maximumExcessStarUsdBps) > 2000n
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid persisted sizing limits" });
    }
    if (
      value.selectedAmount !== null &&
      (BigInt(value.selectedAmount) < BigInt(p.minimumAmount) ||
        BigInt(value.selectedAmount) > BigInt(p.maximumAmount))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "selected amount outside persisted limits",
      });
    }
  });
export type SizingEvidence = z.infer<typeof sizingEvidenceSchema>;

export function sizingPolicyRecord(policy: AutomaticSizingConfig): SizingEvidence["policy"] {
  return {
    ...policy,
    minimumAmount: policy.minimumAmount.toString(),
    maximumAmount: policy.maximumAmount.toString(),
    maximumSettlementInput: policy.maximumSettlementInput.toString(),
    dailySpendLimit: policy.dailySpendLimit.toString(),
    minimumProfitBps: policy.minimumProfitBps.toString(),
    maximumPriceImpactBps: policy.maximumPriceImpactBps.toString(),
    maximumExcessStarUsdBps: policy.maximumExcessStarUsdBps.toString(),
  };
}

export function sizingPolicyFromRecord(policy: SizingEvidence["policy"]): AutomaticSizingConfig {
  return {
    ...policy,
    minimumAmount: BigInt(policy.minimumAmount),
    maximumAmount: BigInt(policy.maximumAmount),
    maximumSettlementInput: BigInt(policy.maximumSettlementInput),
    dailySpendLimit: BigInt(policy.dailySpendLimit),
    minimumProfitBps: BigInt(policy.minimumProfitBps),
    maximumPriceImpactBps: BigInt(policy.maximumPriceImpactBps),
    maximumExcessStarUsdBps: BigInt(policy.maximumExcessStarUsdBps),
  };
}

// A bounded ladder makes no smoothness or unimodality assumption about profit.
export function candidateAmounts(minimum: bigint, maximum: bigint, count: number): bigint[] {
  if (minimum <= 0n || maximum < minimum || !Number.isInteger(count) || count < 2 || count > 16) {
    throw new Error("invalid sizing bounds");
  }
  return [
    ...new Set(
      Array.from(
        { length: count },
        (_, i) => minimum + ((maximum - minimum) * BigInt(i)) / BigInt(count - 1),
      ),
    ),
  ];
}

export function meetsProfitMargin(profit: bigint, input: bigint, bps: bigint): boolean {
  return input > 0n && profit > 0n && profit * 10_000n >= input * bps;
}

// Effective output/input deterioration relative to a small executable reference quote.
// Includes route/fee differences; this is not a claim to measure pure AMM price impact.
export function rateDeteriorationExceeded(
  quote: SwapQuote,
  reference: SwapQuote,
  bps: bigint,
): boolean {
  return (
    quote.quotedAmountOut * reference.amountIn * 10_000n <
    reference.quotedAmountOut * quote.amountIn * (10_000n - bps)
  );
}

export class StaleQuoteError extends Error {}

export function assertFreshQuote(quote: SwapQuote, ttlMs: number): void {
  const age = Date.now() - Date.parse(quote.quotedAt);
  if (!Number.isFinite(age) || age < -5000 || age > ttlMs)
    throw new StaleQuoteError("swap quote is stale or has an invalid timestamp");
  if (
    quote.amountIn <= 0n ||
    quote.minimumAmountOut <= 0n ||
    quote.quotedAmountOut < quote.minimumAmountOut
  ) {
    throw new Error("swap quote has invalid amount bounds");
  }
}

// Exact-input adapter: use observed output to refine a funding input, never assume $1.
// Each iteration is independently quoted. Only a quote that actually covers the amount is used.
export async function findFundingQuote(
  amount: bigint,
  cap: bigint,
  maximumQuotes: number,
  quote: (input: bigint) => Promise<SwapQuote>,
): Promise<SwapQuote> {
  if (cap <= 0n) throw new Error("no settlement budget remains");
  let input = amount < cap ? amount : cap;
  let best: SwapQuote | null = null;
  const seen = new Set<bigint>();
  for (let i = 0; i < maximumQuotes && !seen.has(input); i++) {
    seen.add(input);
    const current = await quote(input);
    if (
      current.amountIn !== input ||
      current.minimumAmountOut <= 0n ||
      current.quotedAmountOut < current.minimumAmountOut
    ) {
      throw new Error("invalid direct funding quote");
    }
    if (current.minimumAmountOut >= amount && (!best || input < best.amountIn)) best = current;
    const next = (input * amount + current.minimumAmountOut - 1n) / current.minimumAmountOut;
    input = next > cap ? cap : next;
    if (best && input >= best.amountIn) break;
  }
  if (!best)
    throw new Error("quote budget could not fund the requested redemption within the capital cap");
  return best;
}

export function cycleExecutionLimits(
  config: RedemptionAppConfig,
): SizingEvidence["executionLimits"] {
  const aquarius = config.runtime.aquarius;
  if (!aquarius) throw new Error("missing Aquarius policy");
  return {
    maximumProtocolFee: config.runtime.maximumFee.toString(),
    maximumTransactionFeeStroops: config.runtime.maximumTransactionFeeStroops.toString(),
    minimumProfitBaseUnits: aquarius.minimumProfitBaseUnits.toString(),
    minimumSignerBalanceStroops: config.runtime.minimumSignerBalanceStroops.toString(),
    minimumSettlementReserveBaseUnits: aquarius.minimumSettlementReserveBaseUnits.toString(),
    buySlippageBps: aquarius.buySlippageBps.toString(),
    sellSlippageBps: aquarius.sellSlippageBps.toString(),
    quoteTtlMs: aquarius.quoteTtlMs,
    maximumSnapshotAgeMs: config.runtime.maxSnapshotAgeMs,
  };
}
