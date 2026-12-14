import { randomUUID } from "node:crypto";

import { redemptionNetworkFingerprint } from "../../shared/domain/network-identity.js";
import type { RedemptionAppConfig } from "../config/schema.js";
import type { RedemptionAttempt } from "../domain/attempt.js";
import { feeStroopsToSettlement } from "../domain/cycle.js";
import type { SwapAttempt } from "../domain/swap-attempt.js";
import type { RedemptionExecutor } from "../ports/redemption-executor.js";
import type { SwapExecutor } from "../ports/swap-executor.js";
import type { TransactionAuditor } from "../ports/transaction-auditor.js";
import type { RedemptionSqliteStore } from "../storage/sqlite-store.js";
import type {
  CycleLegAudit,
  CycleReconciliation,
  CycleReconciliationEvidence,
} from "./cycle-reconciliation.js";
import { expectedCycleLegAuditIssue } from "./cycle-reconciliation.js";

export type CycleRecoveryInspection = CycleReconciliation & { persisted: boolean };

type AttemptLike = RedemptionAttempt | SwapAttempt;

function validateOperatorInput(operatorId: string, note: string): void {
  if (!/^[A-Za-z0-9._@-]{3,128}$/.test(operatorId)) {
    throw new Error("cycle reconciliation operator ID is invalid");
  }
  const trimmedNote = note.trim();
  if (trimmedNote.length < 20 || trimmedNote.length > 2_000) {
    throw new Error("cycle reconciliation note must contain 20 to 2000 characters");
  }
}

export class RedemptionCycleRecoveryService {
  constructor(
    private readonly config: RedemptionAppConfig,
    private readonly swapExecutor: SwapExecutor,
    private readonly redemptionExecutor: RedemptionExecutor,
    private readonly transactionAuditor: TransactionAuditor,
    private readonly store: RedemptionSqliteStore,
  ) {
    if (!config.runtime.aquarius) {
      throw new Error("cycle recovery requires Aquarius funding configuration");
    }
  }

  async inspect(input: {
    cycleId: string;
    operatorId: string;
    note: string;
    persist: boolean;
  }): Promise<CycleRecoveryInspection> {
    validateOperatorInput(input.operatorId, input.note);
    const aquarius = this.config.runtime.aquarius;
    if (!aquarius) throw new Error("cycle recovery requires Aquarius funding configuration");
    const cycle = this.store.getCycle(input.cycleId);
    if (!cycle) throw new Error(`unknown redemption cycle ${input.cycleId}`);
    if (cycle.state !== "ManualIntervention") {
      throw new Error("cycle recovery is only valid for a ManualIntervention cycle");
    }
    if (this.store.listCycleReconciliations(cycle.id).some((record) => record.releasesExposure)) {
      throw new Error("cycle exposure has already been released by a verified reconciliation");
    }
    if (
      cycle.networkFingerprint !== this.#networkFingerprint() ||
      cycle.sourceAccount !== this.swapExecutor.sourceAccount ||
      cycle.sourceAccount !== this.redemptionExecutor.sourceAccount
    ) {
      throw new Error("cycle recovery configuration does not match the persisted cycle identity");
    }
    if (input.persist) {
      await this.#resolveOutstanding(
        cycle.buyAttemptId,
        cycle.redemptionAttemptId,
        cycle.sellAttemptId,
      );
    }
    const buyAttempt = this.store.getSwap(cycle.buyAttemptId);
    const redemptionAttempt = this.store.get(cycle.redemptionAttemptId);
    const sellAttempt = this.store.getSwap(cycle.sellAttemptId);
    const [buy, redemption, sell, settlement, starUsd, collateral, native] = await Promise.all([
      this.#auditLeg(cycle.buyAttemptId, buyAttempt, input.persist),
      this.#auditLeg(cycle.redemptionAttemptId, redemptionAttempt, input.persist),
      this.#auditLeg(cycle.sellAttemptId, sellAttempt, input.persist),
      this.swapExecutor.getTokenBalance(aquarius.settlementAssetSac),
      this.swapExecutor.getTokenBalance(this.config.deployment.starUsd.sac),
      this.swapExecutor.getTokenBalance(this.config.deployment.nativeXlmSac),
      this.swapExecutor.getNativeBalance(),
    ]);
    const issues = [buy.issue, redemption.issue, sell.issue].filter(
      (issue): issue is string => issue !== null,
    );

    const boughtStarUsd =
      buy.transaction?.status === "SUCCESS" && buyAttempt?.state === "Confirmed"
        ? buyAttempt.amountOut
        : 0n;
    const redeemedStarUsd =
      redemption.transaction?.status === "SUCCESS" && redemptionAttempt?.state === "Confirmed"
        ? (redemptionAttempt.result?.redeemedDebt ?? null)
        : 0n;
    const collateralReceived =
      redemption.transaction?.status === "SUCCESS" && redemptionAttempt?.state === "Confirmed"
        ? (redemptionAttempt.result?.collateralSent ?? null)
        : 0n;
    const collateralSold =
      sell.transaction?.status === "SUCCESS" && sellAttempt?.state === "Confirmed"
        ? sellAttempt.quote.amountIn
        : 0n;
    const settlementSpent =
      buy.transaction?.status === "SUCCESS" && buyAttempt?.state === "Confirmed"
        ? buyAttempt.quote.amountIn
        : 0n;
    const settlementReceived =
      sell.transaction?.status === "SUCCESS" && sellAttempt?.state === "Confirmed"
        ? sellAttempt.amountOut
        : 0n;

    if (boughtStarUsd === null) issues.push("confirmed buy output is missing");
    if (redeemedStarUsd === null || collateralReceived === null) {
      issues.push("confirmed redemption output is missing");
    }
    if (settlementReceived === null) issues.push("confirmed sell output is missing");

    let residualStarUsd: bigint | null = null;
    let residualCollateral: bigint | null = null;
    if (boughtStarUsd !== null && redeemedStarUsd !== null) {
      residualStarUsd = boughtStarUsd - redeemedStarUsd;
      if (residualStarUsd < 0n) {
        issues.push("redemption consumed more starUSD than the confirmed buy produced");
        residualStarUsd = null;
      }
    }
    if (collateralReceived !== null) {
      residualCollateral = collateralReceived - collateralSold;
      if (residualCollateral < 0n) {
        issues.push("confirmed sell consumed more collateral than redemption produced");
        residualCollateral = null;
      }
    }

    const transactionFees = [buy, redemption, sell].map(
      (leg) => leg.transaction?.actualFeeStroops ?? 0n,
    );
    const actualFeeStroops = transactionFees.reduce((sum, fee) => sum + fee, 0n);
    const grossSettlementProfit =
      settlementReceived === null ? null : settlementReceived - settlementSpent;
    const estimatedActualFeeCostSettlement =
      sellAttempt?.state === "Confirmed" &&
      sellAttempt.amountOut !== null &&
      sellAttempt.quote.amountIn > 0n
        ? feeStroopsToSettlement(
            actualFeeStroops,
            sellAttempt.quote.amountIn,
            sellAttempt.amountOut,
          )
        : null;
    const allLegsConclusive = buy.conclusive && redemption.conclusive && sell.conclusive;
    const uniqueIssues = [...new Set(issues)];
    const evidence: CycleReconciliationEvidence = {
      allLegsConclusive,
      buy,
      redemption,
      sell,
      residualStarUsd,
      residualCollateral,
      actualFeeStroops,
      estimatedActualFeeCostSettlement,
      grossSettlementProfit,
      estimatedNetProfitAfterActualFees:
        grossSettlementProfit === null || estimatedActualFeeCostSettlement === null
          ? null
          : grossSettlementProfit - estimatedActualFeeCostSettlement,
      balances: {
        settlement,
        starUsd,
        collateral,
        native,
        observedAt: new Date().toISOString(),
      },
      neutralization: null,
      issues: uniqueIssues,
    };
    const outcome =
      allLegsConclusive &&
      uniqueIssues.length === 0 &&
      residualStarUsd !== null &&
      residualCollateral !== null
        ? residualStarUsd === 0n && residualCollateral === 0n
          ? "VerifiedClosed"
          : "VerifiedExposed"
        : "Unresolved";
    const id = randomUUID();
    if (input.persist) {
      if (
        outcome === "VerifiedExposed" &&
        this.store
          .listCycleReconciliations(cycle.id)
          .some((record) => record.outcome === "VerifiedExposed")
      ) {
        throw new Error(
          "cycle already has a VerifiedExposed checkpoint; preserve it and use neutralization mode",
        );
      }
      return {
        ...this.store.appendCycleReconciliation({
          id,
          cycleId: cycle.id,
          operatorId: input.operatorId,
          note: input.note,
          outcome,
          evidence,
        }),
        persisted: true,
      };
    }
    return {
      id,
      cycleId: cycle.id,
      networkFingerprint: cycle.networkFingerprint,
      sourceAccount: cycle.sourceAccount,
      outcome,
      releasesExposure: outcome === "VerifiedClosed",
      operatorId: input.operatorId,
      note: input.note.trim(),
      evidence,
      createdAt: new Date().toISOString(),
      persisted: false,
    };
  }

  async neutralize(input: {
    cycleId: string;
    checkpointReconciliationId: string;
    externalTransactionHashes: string[];
    operatorId: string;
    note: string;
    persist: boolean;
  }): Promise<CycleRecoveryInspection> {
    validateOperatorInput(input.operatorId, input.note);
    const aquarius = this.config.runtime.aquarius;
    if (!aquarius) throw new Error("cycle recovery requires Aquarius funding configuration");
    const cycle = this.store.getCycle(input.cycleId);
    if (!cycle || cycle.state !== "ManualIntervention") {
      throw new Error("neutralization requires a ManualIntervention cycle");
    }
    if (
      cycle.networkFingerprint !== this.#networkFingerprint() ||
      cycle.sourceAccount !== this.swapExecutor.sourceAccount ||
      cycle.sourceAccount !== this.redemptionExecutor.sourceAccount
    ) {
      throw new Error("cycle recovery configuration does not match the persisted cycle identity");
    }
    const reconciliations = this.store.listCycleReconciliations(cycle.id);
    if (reconciliations.some((record) => record.releasesExposure)) {
      throw new Error("cycle exposure has already been released by a verified reconciliation");
    }
    const checkpoint = [...reconciliations]
      .reverse()
      .find((record) => record.outcome === "VerifiedExposed");
    if (
      !checkpoint ||
      checkpoint.id !== input.checkpointReconciliationId ||
      checkpoint.outcome !== "VerifiedExposed" ||
      checkpoint.evidence.residualStarUsd === null ||
      checkpoint.evidence.residualCollateral === null
    ) {
      throw new Error(
        "neutralization requires the latest VerifiedExposed reconciliation checkpoint",
      );
    }
    const hashes = [...new Set(input.externalTransactionHashes)];
    if (
      hashes.length === 0 ||
      hashes.length !== input.externalTransactionHashes.length ||
      hashes.length > 10 ||
      hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))
    ) {
      throw new Error("neutralization requires 1 to 10 unique lowercase transaction hashes");
    }
    const [externalTransactions, settlement, starUsd, collateral, native] = await Promise.all([
      Promise.all(hashes.map((hash) => this.transactionAuditor.audit(hash))),
      this.swapExecutor.getTokenBalance(aquarius.settlementAssetSac),
      this.swapExecutor.getTokenBalance(this.config.deployment.starUsd.sac),
      this.swapExecutor.getTokenBalance(this.config.deployment.nativeXlmSac),
      this.swapExecutor.getNativeBalance(),
    ]);
    const issues: string[] = [];
    let starUsdTransferred = 0n;
    let collateralTransferred = 0n;
    let externalActualFeeStroops = 0n;
    for (const transaction of externalTransactions) {
      if (transaction.status !== "SUCCESS") {
        issues.push(`external transaction ${transaction.transactionHash} is not successful`);
      }
      if (transaction.sourceAccount !== cycle.sourceAccount) {
        issues.push(`external transaction ${transaction.transactionHash} has a different source`);
      }
      if (transaction.feeBump) {
        issues.push(`external transaction ${transaction.transactionHash} is fee-bumped`);
      }
      if (
        transaction.createdAt === null ||
        Date.parse(transaction.createdAt) < Date.parse(checkpoint.createdAt)
      ) {
        issues.push(`external transaction ${transaction.transactionHash} predates the checkpoint`);
      }
      if (transaction.actualFeeStroops === null) {
        issues.push(`external transaction ${transaction.transactionHash} has no charged fee`);
      } else {
        externalActualFeeStroops += transaction.actualFeeStroops;
      }
      for (const transfer of transaction.tokenTransfers) {
        if (transfer.from !== cycle.sourceAccount) continue;
        if (transfer.tokenContract === this.config.deployment.starUsd.sac) {
          starUsdTransferred += transfer.amount;
        }
        if (transfer.tokenContract === this.config.deployment.nativeXlmSac) {
          collateralTransferred += transfer.amount;
        }
      }
    }
    const starUsdRemoved = checkpoint.evidence.balances.starUsd - starUsd;
    const collateralRemoved = checkpoint.evidence.balances.collateral - collateral;
    const settlementChange = settlement - checkpoint.evidence.balances.settlement;
    const remainingStarUsd =
      checkpoint.evidence.residualStarUsd - (starUsdRemoved > 0n ? starUsdRemoved : 0n);
    const remainingCollateral =
      checkpoint.evidence.residualCollateral - (collateralRemoved > 0n ? collateralRemoved : 0n);
    const residualStarUsd = remainingStarUsd > 0n ? remainingStarUsd : 0n;
    const residualCollateral = remainingCollateral > 0n ? remainingCollateral : 0n;
    if (starUsdTransferred < checkpoint.evidence.residualStarUsd) {
      issues.push("external transaction events do not prove removal of residual starUSD");
    }
    if (collateralTransferred < checkpoint.evidence.residualCollateral) {
      issues.push("external transaction events do not prove removal of residual collateral");
    }
    if (starUsdRemoved < checkpoint.evidence.residualStarUsd) {
      issues.push("observed starUSD balance did not decrease by the residual exposure");
    }
    if (collateralRemoved < checkpoint.evidence.residualCollateral) {
      issues.push("observed collateral balance did not decrease by the residual exposure");
    }
    const uniqueIssues = [...new Set(issues)];
    const evidence: CycleReconciliationEvidence = {
      allLegsConclusive: checkpoint.evidence.allLegsConclusive,
      buy: checkpoint.evidence.buy,
      redemption: checkpoint.evidence.redemption,
      sell: checkpoint.evidence.sell,
      residualStarUsd,
      residualCollateral,
      actualFeeStroops: checkpoint.evidence.actualFeeStroops,
      estimatedActualFeeCostSettlement: null,
      grossSettlementProfit: null,
      estimatedNetProfitAfterActualFees: null,
      balances: {
        settlement,
        starUsd,
        collateral,
        native,
        observedAt: new Date().toISOString(),
      },
      neutralization: {
        checkpointReconciliationId: checkpoint.id,
        externalTransactions,
        starUsdRemoved,
        collateralRemoved,
        settlementChange,
        externalActualFeeStroops,
      },
      issues: uniqueIssues,
    };
    const outcome =
      checkpoint.evidence.allLegsConclusive &&
      residualStarUsd === 0n &&
      residualCollateral === 0n &&
      uniqueIssues.length === 0
        ? "VerifiedNeutralized"
        : "Unresolved";
    const id = randomUUID();
    if (input.persist) {
      return {
        ...this.store.appendCycleReconciliation({
          id,
          cycleId: cycle.id,
          operatorId: input.operatorId,
          note: input.note,
          outcome,
          evidence,
        }),
        persisted: true,
      };
    }
    return {
      id,
      cycleId: cycle.id,
      networkFingerprint: cycle.networkFingerprint,
      sourceAccount: cycle.sourceAccount,
      outcome,
      releasesExposure: outcome === "VerifiedNeutralized",
      operatorId: input.operatorId,
      note: input.note.trim(),
      evidence,
      createdAt: new Date().toISOString(),
      persisted: false,
    };
  }

  async #resolveOutstanding(
    buyAttemptId: string,
    redemptionAttemptId: string,
    sellAttemptId: string,
  ): Promise<void> {
    for (const id of [buyAttemptId, sellAttemptId]) {
      const attempt = this.store.getSwap(id);
      if (
        !attempt ||
        !["Signed", "SendStarted", "Submitted", "Ambiguous"].includes(attempt.state)
      ) {
        continue;
      }
      const resolution = await this.swapExecutor.resolveOnce(attempt);
      if (resolution.status === "confirmed" && resolution.amountOut !== null) {
        this.store.transitionSwap(id, "Confirmed", {
          amountOut: resolution.amountOut,
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
        });
      } else if (resolution.status === "failed") {
        this.store.transitionSwap(id, "Failed", {
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
          errorClassification: "operator_reconciled_on_chain_failure",
          errorMessage: resolution.error,
        });
      } else if (resolution.status === "expired-unobserved") {
        this.store.transitionSwap(id, "ExpiredUnobserved", {
          errorClassification: "operator_reconciled_expiry",
          errorMessage: "transaction expired without using its source sequence",
        });
      }
    }
    const redemption = this.store.get(redemptionAttemptId);
    if (
      redemption &&
      ["Signed", "SendStarted", "Submitted", "Ambiguous"].includes(redemption.state)
    ) {
      const resolution = await this.redemptionExecutor.resolveOnce(redemption);
      if (resolution.status === "confirmed" && resolution.result) {
        this.store.transition(redemptionAttemptId, "Confirmed", {
          result: resolution.result,
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
        });
      } else if (resolution.status === "failed") {
        this.store.transition(redemptionAttemptId, "Failed", {
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
          errorClassification: "operator_reconciled_on_chain_failure",
          errorMessage: resolution.error,
        });
      } else if (resolution.status === "expired-unobserved") {
        this.store.transition(redemptionAttemptId, "ExpiredUnobserved", {
          errorClassification: "operator_reconciled_expiry",
          errorMessage: "transaction expired without using its source sequence",
        });
      }
    }
  }

  async #auditLeg(
    attemptId: string,
    attempt: AttemptLike | null,
    persist: boolean,
  ): Promise<CycleLegAudit> {
    if (!attempt) {
      return {
        attemptId,
        persistedState: null,
        transaction: null,
        conclusive: true,
        issue: null,
      };
    }
    if (!attempt.transactionHash) {
      const issue = expectedCycleLegAuditIssue(attempt, null);
      return {
        attemptId,
        persistedState: attempt.state,
        transaction: null,
        conclusive: issue === null,
        issue,
      };
    }
    const transaction = await this.transactionAuditor.audit(attempt.transactionHash);
    const issue = expectedCycleLegAuditIssue(attempt, transaction);
    if (
      persist &&
      !issue &&
      transaction.actualFeeStroops !== null &&
      ["Confirmed", "Failed"].includes(attempt.state)
    ) {
      if ("cycleId" in attempt) {
        this.store.recordSwapActualFee(attempt.id, transaction.actualFeeStroops);
      } else {
        this.store.recordRedemptionActualFee(attempt.id, transaction.actualFeeStroops);
      }
    }
    return {
      attemptId,
      persistedState: attempt.state,
      transaction,
      conclusive: issue === null,
      issue,
    };
  }

  #networkFingerprint(): string {
    return redemptionNetworkFingerprint(this.config.deployment);
  }
}
