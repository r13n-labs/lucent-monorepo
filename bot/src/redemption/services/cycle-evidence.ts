import type { RedemptionCycle } from "../domain/cycle.js";
import type { RedemptionSqliteStore } from "../storage/sqlite-store.js";

/** Explicit allowlist: never serialize an attempt, envelope, preflight, or raw simulation. */
export function cycleEvidence(store: RedemptionSqliteStore, cycle: RedemptionCycle) {
  const buy = store.getSwap(cycle.buyAttemptId);
  const redeem = store.get(cycle.redemptionAttemptId);
  const sell = store.getSwap(cycle.sellAttemptId);
  const legs = [
    { leg: "buy", attempt: buy },
    { leg: "redeem", attempt: redeem },
    { leg: "sell", attempt: sell },
  ].map(({ leg, attempt }) => ({
    leg,
    attemptId: attempt?.id ?? null,
    state: attempt?.state ?? "NotStarted",
    transactionHash: attempt?.transactionHash ?? null,
    confirmedLedger: attempt?.confirmedLedger ?? null,
    actualFeeStroops: attempt?.actualFeeStroops ?? null,
    explorerUrl:
      attempt?.transactionHash && /^[a-f0-9]{64}$/.test(attempt.transactionHash)
        ? `https://stellar.expert/explorer/testnet/tx/${attempt.transactionHash}`
        : null,
  }));
  return {
    network: "testnet",
    verification: "Persisted bot evidence; verify the public transaction receipts independently.",
    cycleId: cycle.id,
    sourceAccount: cycle.sourceAccount,
    state: cycle.state,
    createdAt: cycle.createdAt,
    completedAt: cycle.completedAt,
    sizing: cycle.plan.sizing ?? { mode: "fixed" },
    selectedRedemptionAmount: cycle.plan.redemptionAmount,
    settlementSpent: cycle.plan.settlementInput,
    estimatedBeforeExecution: {
      collateral: cycle.plan.expectedCollateral,
      saleMinimum: cycle.plan.initialSellQuote.minimumAmountOut,
    },
    result: cycle.result,
    residualStarUsd:
      buy?.amountOut !== null && buy?.amountOut !== undefined && redeem?.result
        ? buy.amountOut - redeem.result.redeemedDebt
        : null,
    residualCollateral:
      redeem?.result && sell?.state === "Confirmed"
        ? redeem.result.collateralSent - sell.quote.amountIn
        : null,
    errorClassification: cycle.errorClassification,
    legs,
  };
}
