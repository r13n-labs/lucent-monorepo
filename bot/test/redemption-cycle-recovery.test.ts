import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import type { RedemptionCyclePlan } from "../src/redemption/domain/cycle.js";
import type { RedemptionExecutor } from "../src/redemption/ports/redemption-executor.js";
import type { SwapExecutor, SwapQuote } from "../src/redemption/ports/swap-executor.js";
import type {
  TransactionAuditEvidence,
  TransactionAuditor,
} from "../src/redemption/ports/transaction-auditor.js";
import { RedemptionCycleRecoveryService } from "../src/redemption/services/cycle-recovery-service.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function quote(leg: SwapQuote["leg"]): SwapQuote {
  const buy = leg === "buy-star-usd";
  return {
    leg,
    kind: buy ? "direct" : "chained",
    inputToken: buy ? "settlement" : "xlm",
    outputToken: buy ? "starUSD" : "settlement",
    amountIn: buy ? 10n : 50n,
    quotedAmountOut: buy ? 10n : 20n,
    minimumAmountOut: buy ? 10n : 19n,
    route: [{ poolId: "pool", poolHash: "11".repeat(32), tokenIn: "a", tokenOut: "b" }],
    swapChainXdr: buy ? null : "AAAA",
    quotedAt: new Date().toISOString(),
  };
}

function plan(): RedemptionCyclePlan {
  return {
    redemptionAmount: 10n,
    settlementInput: 10n,
    expectedCollateral: 50n,
    buyQuote: quote("buy-star-usd"),
    initialSellQuote: quote("sell-collateral"),
    activeSellQuote: quote("sell-collateral"),
    maximumFeeReserveSettlement: 10n,
    worstCaseSettlementOutput: 19n,
    worstCaseProfit: 8n,
    plannedAt: new Date().toISOString(),
  };
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "lucent-cycle-recovery-"));
  directories.push(directory);
  const source = Keypair.random().publicKey();
  const dataPath = join(directory, "state.sqlite");
  const config = loadRedemptionConfig({
    LUCENT_ENV: "testnet",
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
    LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
    LUCENT_SUBMIT_RPC_URL: "https://soroban-testnet.stellar.org",
    LUCENT_HORIZON_URL: "https://horizon-testnet.stellar.org",
    LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    REDEMPTION_VIEWER_PUBLIC_KEY: source,
    REDEMPTION_FUNDING_MODE: "aquarius",
    REDEMPTION_AQUARIUS_API_URL: "https://example.test",
    REDEMPTION_AQUARIUS_ROUTER_ID: "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD",
    REDEMPTION_AQUARIUS_ROUTER_WASM_SHA256: "00".repeat(32),
    REDEMPTION_SETTLEMENT_ASSET_CODE: "USDC",
    REDEMPTION_SETTLEMENT_ASSET_ISSUER: "GAHPYWLK6YRN7CVYZOO4H3VDRZ7PVF5UJGLZCSPAEIKJE2XSWF5LAGER",
    REDEMPTION_SETTLEMENT_ASSET_SAC: "CAZRY5GSFBFXD7H6GAFBA5YGYQTDXU4QKWKMYFWBAZFUCURN3WKX6LF5",
    REDEMPTION_AQUARIUS_BUY_POOL_ID: "CD5RDA7NGABBS5N6C7MHI2IZVUYXIHUKTUU6D422Q2DZXYDCI6M75VQ5",
    REDEMPTION_AQUARIUS_BUY_POOL_HASH: "11".repeat(32),
    REDEMPTION_AQUARIUS_POOL_WASM_SHA256_ALLOWLIST: "22".repeat(32),
    REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST:
      "CA3ONLQ2ICEVLKPN6DVOISTH4P2Q6K5EDH6RFTVVQ3LCJ6CZLT2FD466",
    REDEMPTION_DATA_PATH: dataPath,
  });
  const fingerprint = createHash("sha256")
    .update(
      `${config.deployment.networkPassphrase}:${config.deployment.collateralRegistry}:${config.deployment.manifestFingerprint}`,
    )
    .digest("hex");
  const store = new RedemptionSqliteStore(dataPath);
  const balanceValues = { settlement: 2_000n, starUsd: 3_000n, collateral: 4_000n, native: 1_000n };
  const balances = {
    async getNativeBalance() {
      return balanceValues.native;
    },
    async getTokenBalance(token: string) {
      if (token === config.runtime.aquarius?.settlementAssetSac) return balanceValues.settlement;
      if (token === config.deployment.starUsd.sac) return balanceValues.starUsd;
      return balanceValues.collateral;
    },
  } as unknown as SwapExecutor;
  const redemptionExecutor = { sourceAccount: source } as unknown as RedemptionExecutor;
  const transactions = new Map<string, TransactionAuditEvidence>();
  const auditor: TransactionAuditor = {
    async audit(hash) {
      const evidence = transactions.get(hash);
      if (!evidence) throw new Error(`missing fake transaction ${hash}`);
      return evidence;
    },
  };
  const service = new RedemptionCycleRecoveryService(
    config,
    Object.assign(balances, { sourceAccount: source }),
    redemptionExecutor,
    auditor,
    store,
  );
  return { config, dataPath, fingerprint, source, store, service, transactions, balanceValues };
}

function evidence(
  hash: string,
  sourceAccount: string,
  sequence: bigint,
  fee: bigint,
): TransactionAuditEvidence {
  return {
    transactionHash: hash,
    status: "SUCCESS",
    sourceAccount,
    sourceSequence: sequence,
    feeSource: sourceAccount,
    feeBump: false,
    ledger: 100n + sequence,
    createdAt: new Date().toISOString(),
    actualFeeStroops: fee,
    latestLedger: 200n,
    latestLedgerCloseTime: 2_000_000_000n,
    tokenTransfers: [],
  };
}

function persistConfirmedLegs(context: ReturnType<typeof setup>, includeSell: boolean): string {
  const { store, fingerprint, source, transactions } = context;
  const cyclePlan = plan();
  cyclePlan.initialSellQuote = {
    ...cyclePlan.initialSellQuote,
    inputToken: context.config.deployment.nativeXlmSac,
  };
  cyclePlan.activeSellQuote = {
    ...(cyclePlan.activeSellQuote ?? cyclePlan.initialSellQuote),
    inputToken: context.config.deployment.nativeXlmSac,
  };
  let cycle = store.createCycle({
    id: includeSell ? "closed-cycle" : "exposed-cycle",
    networkFingerprint: fingerprint,
    sourceAccount: source,
    plan: cyclePlan,
  });
  cycle = store.transitionCycle(cycle.id, "Buying");
  let buy = store.createSwap({
    id: cycle.buyAttemptId,
    cycleId: cycle.id,
    networkFingerprint: fingerprint,
    sourceAccount: source,
    quote: cycle.plan.buyQuote,
  });
  buy = store.transitionSwap(buy.id, "Simulating");
  buy = store.transitionSwap(buy.id, "Simulated", {
    sourceSequence: 1n,
    maxTime: 2_000_000_000n,
    totalFee: 100n,
  });
  const buyHash = "ab".repeat(32);
  buy = store.transitionSwap(buy.id, "Signed", {
    signedEnvelopeXdr: "buy",
    transactionHash: buyHash,
  });
  buy = store.transitionSwap(buy.id, "SendStarted");
  buy = store.transitionSwap(buy.id, "Submitted");
  store.transitionSwap(buy.id, "Confirmed", { amountOut: 10n, confirmedLedger: 101n });
  transactions.set(buyHash, evidence(buyHash, source, 1n, 60n));
  cycle = store.transitionCycle(cycle.id, "Bought");
  cycle = store.transitionCycle(cycle.id, "Redeeming");
  let redemption = store.create({
    id: cycle.redemptionAttemptId,
    networkFingerprint: fingerprint,
    sourceAccount: source,
    amount: 10n,
    maximumFee: 1n,
    preflight: {},
  });
  redemption = store.transition(redemption.id, "Simulating");
  redemption = store.transition(redemption.id, "Simulated", {
    sourceSequence: 2n,
    maxTime: 2_000_000_000n,
    totalFee: 100n,
  });
  const redemptionHash = "bc".repeat(32);
  redemption = store.transition(redemption.id, "Signed", {
    signedEnvelopeXdr: "redemption",
    transactionHash: redemptionHash,
  });
  redemption = store.transition(redemption.id, "SendStarted");
  redemption = store.transition(redemption.id, "Submitted");
  store.transition(redemption.id, "Confirmed", {
    confirmedLedger: 102n,
    result: {
      requestedDebt: 10n,
      allocatedDebt: 10n,
      redeemedDebt: 10n,
      collateralSent: 50n,
      collateralFee: 1n,
      branchesUsed: 1,
    },
  });
  transactions.set(redemptionHash, evidence(redemptionHash, source, 2n, 70n));
  cycle = store.transitionCycle(cycle.id, "Redeemed");
  if (includeSell) {
    cycle = store.transitionCycle(cycle.id, "Selling");
    let sell = store.createSwap({
      id: cycle.sellAttemptId,
      cycleId: cycle.id,
      networkFingerprint: fingerprint,
      sourceAccount: source,
      quote: cycle.plan.activeSellQuote ?? cycle.plan.initialSellQuote,
    });
    sell = store.transitionSwap(sell.id, "Simulating");
    sell = store.transitionSwap(sell.id, "Simulated", {
      sourceSequence: 3n,
      maxTime: 2_000_000_000n,
      totalFee: 100n,
    });
    const sellHash = "cd".repeat(32);
    sell = store.transitionSwap(sell.id, "Signed", {
      signedEnvelopeXdr: "sell",
      transactionHash: sellHash,
    });
    sell = store.transitionSwap(sell.id, "SendStarted");
    sell = store.transitionSwap(sell.id, "Submitted");
    store.transitionSwap(sell.id, "Confirmed", { amountOut: 20n, confirmedLedger: 103n });
    transactions.set(sellHash, evidence(sellHash, source, 3n, 80n));
  }
  store.transitionCycle(cycle.id, "ManualIntervention", {
    errorClassification: "operator_test",
    errorMessage: "cycle completion was interrupted",
  });
  return cycle.id;
}

describe("redemption cycle operator reconciliation", () => {
  it("keeps dry-run read-only and releases only exact verified closure", async () => {
    const context = setup();
    const cycleId = persistConfirmedLegs(context, true);
    const input = {
      cycleId,
      operatorId: "operator.test",
      note: "Verified all original transaction receipts after the interrupted cycle.",
    };

    const preview = await context.service.inspect({ ...input, persist: false });
    expect(preview).toMatchObject({
      persisted: false,
      outcome: "VerifiedClosed",
      releasesExposure: true,
      evidence: {
        allLegsConclusive: true,
        residualStarUsd: 0n,
        residualCollateral: 0n,
        actualFeeStroops: 210n,
        grossSettlementProfit: 10n,
      },
    });
    expect(context.store.listCycleReconciliations(cycleId)).toEqual([]);
    expect(context.store.getSwap(`${cycleId}:buy`)?.actualFeeStroops).toBeNull();
    expect(
      context.store.latestManualInterventionCycle(context.fingerprint, context.source)?.id,
    ).toBe(cycleId);

    const applied = await context.service.inspect({ ...input, persist: true });
    expect(applied).toMatchObject({ persisted: true, outcome: "VerifiedClosed" });
    expect(context.store.listCycleReconciliations(cycleId)).toHaveLength(1);
    expect(context.store.getSwap(`${cycleId}:buy`)?.actualFeeStroops).toBe(60n);
    expect(context.store.get(`${cycleId}:redeem`)?.actualFeeStroops).toBe(70n);
    expect(context.store.getSwap(`${cycleId}:sell`)?.actualFeeStroops).toBe(80n);
    expect(
      context.store.latestManualInterventionCycle(context.fingerprint, context.source),
    ).toBeNull();
    context.store.close();
  });

  it("persists exposure evidence without releasing the latch", async () => {
    const context = setup();
    const cycleId = persistConfirmedLegs(context, false);
    const applied = await context.service.inspect({
      cycleId,
      operatorId: "operator.test",
      note: "Confirmed the redemption completed but collateral inventory remains unsold.",
      persist: true,
    });

    expect(applied).toMatchObject({
      outcome: "VerifiedExposed",
      releasesExposure: false,
      evidence: { residualStarUsd: 0n, residualCollateral: 50n },
    });
    expect(
      context.store.latestManualInterventionCycle(context.fingerprint, context.source)?.id,
    ).toBe(cycleId);
    await expect(
      context.service.inspect({
        cycleId,
        operatorId: "operator.test",
        note: "A repeated inspection must not replace the original balance checkpoint.",
        persist: true,
      }),
    ).rejects.toThrow(/already has a VerifiedExposed checkpoint/);
    expect(() =>
      context.store.appendCycleReconciliation({
        id: "fabricated-close",
        cycleId,
        operatorId: "operator.test",
        note: "A caller cannot replace the derived collateral residual with a zero value.",
        outcome: "VerifiedClosed",
        evidence: { ...applied.evidence, residualCollateral: 0n },
      }),
    ).toThrow(/residuals do not match/);
    context.store.close();
  });

  it("releases a verified exposure after outbound token events and balance deltas agree", async () => {
    const context = setup();
    const cycleId = persistConfirmedLegs(context, false);
    const checkpoint = await context.service.inspect({
      cycleId,
      operatorId: "operator.test",
      note: "Recorded the residual collateral before the controlled treasury transfer.",
      persist: true,
    });
    const buyHash = "ab".repeat(32);
    const originalBuyEvidence = context.transactions.get(buyHash);
    if (!originalBuyEvidence) throw new Error("missing buy evidence fixture");
    context.transactions.set(buyHash, {
      ...originalBuyEvidence,
      status: "NOT_FOUND",
      sourceAccount: null,
      sourceSequence: null,
      feeSource: null,
      ledger: null,
      createdAt: null,
      actualFeeStroops: null,
      tokenTransfers: [],
    });
    const laterAudit = await context.service.inspect({
      cycleId,
      operatorId: "operator.test",
      note: "Recorded a later temporary RPC evidence gap without replacing the checkpoint.",
      persist: true,
    });
    expect(laterAudit.outcome).toBe("Unresolved");
    context.transactions.set(buyHash, originalBuyEvidence);
    const externalHash = "ef".repeat(32);
    const external = evidence(externalHash, context.source, 10n, 5n);
    external.createdAt = new Date(Date.parse(checkpoint.createdAt) + 1_000).toISOString();
    external.tokenTransfers = [
      {
        tokenContract: context.config.deployment.nativeXlmSac,
        from: context.source,
        to: Keypair.random().publicKey(),
        amount: 50n,
      },
    ];
    context.transactions.set(externalHash, external);
    context.balanceValues.collateral -= 50n;

    const preview = await context.service.neutralize({
      cycleId,
      checkpointReconciliationId: checkpoint.id,
      externalTransactionHashes: [externalHash],
      operatorId: "operator.test",
      note: "Verified the residual collateral transfer against events and account balances.",
      persist: false,
    });
    expect(preview).toMatchObject({
      persisted: false,
      outcome: "VerifiedNeutralized",
      releasesExposure: true,
      evidence: {
        residualStarUsd: 0n,
        residualCollateral: 0n,
        neutralization: {
          checkpointReconciliationId: checkpoint.id,
          collateralRemoved: 50n,
          externalActualFeeStroops: 5n,
        },
      },
    });
    expect(
      context.store.latestManualInterventionCycle(context.fingerprint, context.source)?.id,
    ).toBe(cycleId);

    const applied = await context.service.neutralize({
      cycleId,
      checkpointReconciliationId: checkpoint.id,
      externalTransactionHashes: [externalHash],
      operatorId: "operator.test",
      note: "Verified the residual collateral transfer against events and account balances.",
      persist: true,
    });
    expect(applied.outcome).toBe("VerifiedNeutralized");
    expect(
      context.store.latestManualInterventionCycle(context.fingerprint, context.source),
    ).toBeNull();
    await expect(
      context.service.inspect({
        cycleId,
        operatorId: "operator.test",
        note: "A released cycle cannot receive another reconciliation record.",
        persist: false,
      }),
    ).rejects.toThrow(/already been released/);
    context.store.close();
  });

  it("does not release on a balance decrease without matching token-transfer events", async () => {
    const context = setup();
    const cycleId = persistConfirmedLegs(context, false);
    const checkpoint = await context.service.inspect({
      cycleId,
      operatorId: "operator.test",
      note: "Recorded residual collateral before testing incomplete external evidence.",
      persist: true,
    });
    const externalHash = "fa".repeat(32);
    const external = evidence(externalHash, context.source, 10n, 5n);
    external.createdAt = new Date(Date.parse(checkpoint.createdAt) + 1_000).toISOString();
    context.transactions.set(externalHash, external);
    context.balanceValues.collateral -= 50n;

    const preview = await context.service.neutralize({
      cycleId,
      checkpointReconciliationId: checkpoint.id,
      externalTransactionHashes: [externalHash],
      operatorId: "operator.test",
      note: "This preview must remain unresolved because transfer events are missing.",
      persist: false,
    });
    expect(preview.outcome).toBe("Unresolved");
    expect(preview.evidence.issues).toContain(
      "external transaction events do not prove removal of residual collateral",
    );
    expect(
      context.store.latestManualInterventionCycle(context.fingerprint, context.source)?.id,
    ).toBe(cycleId);
    context.store.close();
  });

  it("makes reconciliation records append-only at the database boundary", async () => {
    const context = setup();
    const cycleId = persistConfirmedLegs(context, true);
    await context.service.inspect({
      cycleId,
      operatorId: "operator.test",
      note: "Verified all original transaction receipts after the interrupted cycle.",
      persist: true,
    });
    context.store.close();

    const database = new Database(context.dataPath);
    expect(() => database.prepare("DELETE FROM redemption_cycle_reconciliations").run()).toThrow(
      /append-only/,
    );
    database.close();
  });
});
