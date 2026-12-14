import type { StellarBlock } from "@subql/types-stellar";
import { Branch, BranchHourStat, ContractObservation, ReconcileCheck } from "../types";
import { ADDRESSES, HISTORY_MODE } from "../config";
import { bootstrapIfNeeded, indexerState } from "../chain/bootstrap";
import { sampleView } from "../chain/views";
import { discoverRegistry } from "../chain/registry";
import { ensureBranch, ensureStabilityPool } from "./common";

export async function handleEnsureBootstrap(block: StellarBlock): Promise<void> {
  const state = await indexerState(block.sequence);
  state.indexedLedger = block.sequence - 1; await state.save();
  // Block handlers precede events. Finalize the prior UTC hour only at its
  // boundary, using the completed previous ledger's event projection.
  const now = new Date(block.closed_at);
  const hour = Math.floor(now.getTime() / 3_600_000);
  const last = await ContractObservation.get("internal:lastBlockTime");
  if (HISTORY_MODE === "fullReplay" && last?.value && Math.floor(Number(last.value) / 3_600_000) === hour - 1) {
    const id = `0:${(hour - 1) * 3600}`;
    if (!(await BranchHourStat.get(id))) {
      const b = await ensureBranch(), p = await ensureStabilityPool(b);
      // totalDeposits is undefined until a branch has a full-history baseline
      // (see ensureStabilityPool). fullReplay implies one for the primary
      // branch, but skip just this rollup rather than assert, so a partial
      // branch cannot throw and take reconcile/bootstrap down with it.
      if (p.totalDeposits !== undefined) await BranchHourStat.create({ id, branchId: b.id, hourStart: BigInt((hour - 1) * 3600), timestamp: new Date((hour - 1) * 3_600_000),
        totalCollateral: b.totalCollateral, totalDebt: b.totalDebt, activeTroveCount: b.activeTroveCount,
        averageInterestRate: b.recordedDebt > 0n ? b.weightedDebtSum / b.recordedDebt : 0n,
        stabilityPoolDeposits: p.totalDeposits, price: b.lastPrice, baseRate: b.baseRate, ledger: block.sequence - 1 }).save();
    }
  }
  await ContractObservation.create({ id: "internal:lastBlockTime", contract: "internal", method: "lastBlockTime", value: String(now.getTime()), observedLedger: block.sequence, observedAt: now }).save();
  if (Date.now() - now.getTime() > 60_000) return;
  if (block.sequence % 60 === 1) await discoverRegistry();
  await reconcileCompletedLedger(block);
  if (!state.discoveryComplete || block.sequence % 6 === 0) await bootstrapIfNeeded(block.sequence);
  // One additional branch per turn, never an unbounded fan-out. Each branch
  // has its own persisted discovery cursor and failure backoff.
  if (block.sequence % 6 === 3) {
    // Registry MAX_COLLATERALS is 10. Fetch the complete bounded set and sort
    // locally: SubQuery's cache-first store cannot promise global SQL ordering.
    const branches = await Branch.getByFields([["index", "in", [1, 2, 3, 4, 5, 6, 7, 8, 9]]], { limit: 10 });
    branches.sort((a, b) => a.index! - b.index!);
    const next = branches.find(b => b.index! > (state.branchCursor ?? 0)) ?? branches[0];
    if (next) await bootstrapIfNeeded(block.sequence, next);
    const latest = await indexerState(block.sequence);
    latest.branchCursor = next?.index ?? 0; await latest.save();
  }
  if (block.sequence % 6 === 0) await handlePeriodic(block);
}

export async function reconcileCompletedLedger(block: StellarBlock): Promise<void> {
  const c = ADDRESSES.contracts, b = await ensureBranch(), p = await ensureStabilityPool(b);
  const fields: [string, string, bigint | undefined][] = [[c.active_pool, "accounted_collateral", b.activeCollateral],
    [c.stability_pool, "total_deposits", p.totalDeposits], [c.stability_pool, "collateral_balance", p.collateralBalance]];
  const drift: string[] = [], missing: string[] = [], failed: string[] = [];
  let matching = 0;
  for (const [contract, method, indexed] of fields) {
    const row = await ContractObservation.get(`${contract}:${method}`);
    if (row?.error) failed.push(method);
    else if (indexed === undefined || HISTORY_MODE !== "fullReplay" || row?.observedLedger !== block.sequence - 1 || row.value == null) missing.push(method);
    else { matching++; if (BigInt(JSON.parse(row.value)) !== indexed) drift.push(`${method}: indexed=${indexed} observed=${row.value}`); }
  }
  if (!matching && block.sequence % 6 !== 0) return;
  const outcome = failed.length ? "failed" : drift.length ? "drifted" : missing.length ? "incomplete" : "passed";
  await ReconcileCheck.create({ id: `0:${block.sequence - 1}`, branchId: b.id, ledger: block.sequence - 1,
    timestamp: new Date(block.closed_at), ok: outcome === "passed", outcome, fields: fields.map(([, m]) => m).join(","),
    drift: [...drift, ...missing.map(m => `${m}: no matching ledger/baseline`), ...failed.map(m => `${m}: read failed`)].join("; ") || undefined }).save();
}

export async function handlePeriodic(block: StellarBlock): Promise<void> {
  if (Date.now() - new Date(block.closed_at).getTime() > 60_000) return;
  const c = ADDRESSES.contracts;
  const reads: [string, string][] = [[c.branch_manager, "total_debt"], [c.branch_manager, "redemption_price"],
    [c.trove_manager, "active_count"], [c.stability_pool, "total_deposits"],
    [c.stability_pool, "collateral_balance"], [c.active_pool, "accounted_collateral"]];
  const config: [string, string][] = [[c.branch_manager, "risk_parameters"], [c.branch_manager, "bootstrapping"],
    [c.branch_manager, "minting_debt_allowed"], [c.branch_manager, "shutdown_time"], [c.active_pool, "debt"],
    [c.default_pool, "debt"], [c.default_pool, "accounted_collateral"], [c.stability_pool, "yield_owed"],
    [c.stability_pool, "yield_pending"], [c.collateral_registry, "base_rate"]];
  reads.push(config[Math.floor(block.sequence / 6) % config.length]);
  // Rotate the first read so a slow endpoint cannot starve later fields.
  const offset = Math.floor(block.sequence / 6) % reads.length;
  const scheduled = [...reads.slice(offset), ...reads.slice(0, offset)];
  const deadline = Date.now() + 8000;
  for (let i = 0; i < scheduled.length && Date.now() < deadline; i += 2) await Promise.all(scheduled.slice(i, i + 2).map(async ([contract, method]) => {
    const id = `${contract}:${method}`;
    const row = await ContractObservation.get(id) ?? ContractObservation.create({ id, contract, method, observedAt: new Date(0) });
    try {
      const result = await sampleView(contract, method, [], Math.max(1, deadline - Date.now()));
      row.value = JSON.stringify(result.value, (_, v) => typeof v === "bigint" ? String(v) : v);
      row.observedLedger = result.ledger; row.observedAt = new Date(); row.error = undefined;
    } catch (error) { row.error = String(error).slice(0, 1500); }
    await row.save();
  }));
}
