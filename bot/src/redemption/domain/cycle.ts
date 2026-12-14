import { ceilDiv as divideCeil } from "../../shared/domain/precision.js";
import type { SwapQuote } from "../ports/swap-executor.js";
import type { SizingEvidence } from "./sizing.js";

export const REDEMPTION_CYCLE_STATES = [
  "Created",
  "PolicyRejected",
  "Buying",
  "Bought",
  "Redeeming",
  "Redeemed",
  "Selling",
  "Confirmed",
  "Failed",
  "ManualIntervention",
  "SimulationOnly",
  "Abandoned",
] as const;

export type RedemptionCycleState = (typeof REDEMPTION_CYCLE_STATES)[number];

const TERMINAL: readonly RedemptionCycleState[] = [
  "PolicyRejected",
  "Confirmed",
  "Failed",
  "ManualIntervention",
  "SimulationOnly",
  "Abandoned",
];

const ALLOWED: Record<RedemptionCycleState, readonly RedemptionCycleState[]> = {
  Created: ["PolicyRejected", "Buying", "SimulationOnly", "Abandoned"],
  PolicyRejected: [],
  Buying: ["Bought", "Failed", "ManualIntervention"],
  Bought: ["Redeeming", "ManualIntervention"],
  Redeeming: ["Redeemed", "ManualIntervention"],
  Redeemed: ["Selling", "ManualIntervention"],
  Selling: ["Confirmed", "ManualIntervention"],
  Confirmed: [],
  Failed: [],
  ManualIntervention: [],
  SimulationOnly: [],
  Abandoned: [],
};

export type RedemptionCyclePlan = {
  maxIterations?: number;
  sizing?: SizingEvidence;
  redemptionAmount: bigint;
  settlementInput: bigint;
  expectedCollateral: bigint;
  buyQuote: SwapQuote;
  initialSellQuote: SwapQuote;
  activeSellQuote: SwapQuote | null;
  maximumFeeReserveSettlement: bigint;
  worstCaseSettlementOutput: bigint;
  worstCaseProfit: bigint;
  plannedAt: string;
};

export type RedemptionCycleResult = {
  boughtStarUsd: bigint;
  redeemedStarUsd: bigint;
  collateralReceived: bigint;
  settlementReceived: bigint;
  maximumFeeBudgetStroops: bigint;
  maximumFeeBudgetCostSettlement: bigint;
  grossSettlementProfit: bigint;
  conservativeProfitAfterMaximumFees: bigint;
  actualFeeStroops: bigint | null;
  estimatedActualFeeCostSettlement: bigint | null;
  estimatedNetProfitAfterActualFees: bigint | null;
};

export type RedemptionCycle = {
  id: string;
  networkFingerprint: string;
  sourceAccount: string;
  state: RedemptionCycleState;
  plan: RedemptionCyclePlan;
  buyAttemptId: string;
  redemptionAttemptId: string;
  sellAttemptId: string;
  result: RedemptionCycleResult | null;
  errorClassification: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type RedemptionCyclePatch = Partial<
  Pick<RedemptionCycle, "plan" | "result" | "errorClassification" | "errorMessage">
>;

export function isTerminalCycleState(state: RedemptionCycleState): boolean {
  return TERMINAL.includes(state);
}

export function assertCycleTransition(from: RedemptionCycleState, to: RedemptionCycleState): void {
  if (!ALLOWED[from].includes(to)) {
    throw new Error(`invalid redemption cycle transition: ${from} -> ${to}`);
  }
}

export function feeStroopsToSettlement(
  feeStroops: bigint,
  collateralAmount: bigint,
  minimumSettlementOutput: bigint,
): bigint {
  if (feeStroops < 0n || collateralAmount <= 0n || minimumSettlementOutput < 0n) {
    throw new RangeError("invalid cycle fee-conversion inputs");
  }
  return divideCeil(feeStroops * minimumSettlementOutput, collateralAmount);
}

export function evaluateCycleEconomics(input: {
  settlementInput: bigint;
  redemptionAmount: bigint;
  buyQuote: SwapQuote;
  sellQuote: SwapQuote;
  maximumFeePerTransactionStroops: bigint;
  minimumProfitBaseUnits: bigint;
  transactionCount?: 1 | 3;
}): {
  ready: boolean;
  blockers: string[];
  plan: Omit<RedemptionCyclePlan, "plannedAt" | "activeSellQuote">;
} {
  const blockers: string[] = [];
  if (input.settlementInput <= 0n || input.redemptionAmount <= 0n) {
    blockers.push("cycle amounts must be positive");
  }
  if (input.maximumFeePerTransactionStroops < 0n) {
    blockers.push("cycle transaction fee cap must be non-negative");
  }
  if (
    input.buyQuote.leg !== "buy-star-usd" ||
    input.buyQuote.kind !== "direct" ||
    input.sellQuote.leg !== "sell-collateral" ||
    input.sellQuote.kind !== "chained"
  ) {
    blockers.push("cycle quote legs or swap kinds are invalid");
  }
  if (input.buyQuote.amountIn !== input.settlementInput) {
    blockers.push("buy quote input does not match the reserved settlement amount");
  }
  if (
    input.buyQuote.amountIn <= 0n ||
    input.buyQuote.quotedAmountOut <= 0n ||
    input.buyQuote.minimumAmountOut <= 0n ||
    input.buyQuote.minimumAmountOut > input.buyQuote.quotedAmountOut ||
    input.sellQuote.amountIn <= 0n ||
    input.sellQuote.quotedAmountOut <= 0n ||
    input.sellQuote.minimumAmountOut <= 0n ||
    input.sellQuote.minimumAmountOut > input.sellQuote.quotedAmountOut
  ) {
    blockers.push("cycle quotes contain invalid amount bounds");
  }
  if (
    input.buyQuote.inputToken === input.buyQuote.outputToken ||
    input.sellQuote.inputToken === input.sellQuote.outputToken ||
    input.buyQuote.inputToken !== input.sellQuote.outputToken ||
    input.buyQuote.outputToken === input.sellQuote.inputToken
  ) {
    blockers.push(
      "cycle quote assets do not form settlement -> starUSD -> collateral -> settlement",
    );
  }
  if (input.buyQuote.minimumAmountOut < input.redemptionAmount) {
    blockers.push("buy quote minimum output does not fund the requested redemption");
  }
  const canConvertFees =
    input.maximumFeePerTransactionStroops >= 0n &&
    input.sellQuote.amountIn > 0n &&
    input.sellQuote.minimumAmountOut >= 0n;
  const maximumFeeReserveSettlement = canConvertFees
    ? feeStroopsToSettlement(
        input.maximumFeePerTransactionStroops * BigInt(input.transactionCount ?? 3),
        input.sellQuote.amountIn,
        input.sellQuote.minimumAmountOut,
      )
    : 0n;
  const worstCaseProfit =
    input.sellQuote.minimumAmountOut - input.settlementInput - maximumFeeReserveSettlement;
  if (worstCaseProfit < input.minimumProfitBaseUnits) {
    blockers.push(
      `worst-case cycle profit ${worstCaseProfit} is below minimum ${input.minimumProfitBaseUnits}`,
    );
  }
  return {
    ready: blockers.length === 0,
    blockers: [...new Set(blockers)],
    plan: {
      redemptionAmount: input.redemptionAmount,
      settlementInput: input.settlementInput,
      expectedCollateral: input.sellQuote.amountIn,
      buyQuote: input.buyQuote,
      initialSellQuote: input.sellQuote,
      maximumFeeReserveSettlement,
      worstCaseSettlementOutput: input.sellQuote.minimumAmountOut,
      worstCaseProfit,
    },
  };
}
