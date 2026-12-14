import type { SorobanEvent } from "@subql/types-stellar";
import { ADDRESSES } from "../config";
import { decodeEvent, eventKey } from "../decode/scval";
import { BranchContract, ProtocolEvent, RefreshRequest } from "../types";
import * as tm from "./troveManager";
import * as bo from "./borrowerOps";
import * as pools from "./pools";
import * as sp from "./stabilityPool";
import * as bm from "./branchManager";
import * as registry from "./registry";
import * as surplus from "./collSurplus";
import { handleTroveNftEvent } from "./troveNft";
import { handleStarUsdSacEvent } from "./starUsd";
import { handlePriceFeedEvent } from "./priceFeed";
import { branchIdFor, ensureBranch } from "./common";

const handlers: Record<string, (e: SorobanEvent) => Promise<void>> = {
  "trove/updated": tm.handleTroveUpdated, "trove_manager/initialized": tm.handleTroveManagerInitialized,
  "interest/delegate": bo.handleDelegateChanged, "interest/batch_manager": bo.handleBatchManagerRegistered,
  "interest/batch_parameters": bo.handleBatchParametersUpdated, "interest/batch_membership": bo.handleBatchMembershipChanged,
  "collateral/deposited": pools.handleActiveCollateralDeposited, "collateral/withdrawn": pools.handleActiveCollateralWithdrawn,
  "debt/aggregate_updated": pools.handleAggregateDebtUpdated, "interest/aggregate_minted": pools.handleAggregateInterestMinted,
  "interest/batch_fee_minted": pools.handleBatchFeeMinted, "active_pool/shutdown": pools.handleActivePoolShutdown,
  "default_pool/collateral_received": pools.handleDefaultCollateralReceived, "default_pool/collateral_sent": pools.handleDefaultCollateralSent,
  "default_pool/debt_increased": pools.handleDefaultDebtIncreased, "default_pool/debt_decreased": pools.handleDefaultDebtDecreased,
  "stability_pool/deposit": sp.handleSpDepositChanged, "stability_pool/offset": sp.handleSpOffsetApplied,
  "stability_pool/collateral_claimed": sp.handleSpCollateralClaimed,
  "surplus/accounted": surplus.handleSurplusAccounted, "surplus/claimed": surplus.handleSurplusClaimed,
  "liquidation/batch": bm.handleLiquidationBatch, "redemption/processed": bm.handleBranchRedemption,
  "risk/executed": bm.handleRiskExecuted, "branch/shutdown": bm.handleBranchShutdown,
  "branch/price_feed_failure": bm.handlePriceFeedFailureShutdown,
  "branch/oracle_failure": bm.handlePriceFeedFailureShutdown, // Historical event topic.
  "minting/pause_changed": bm.handleMintingPauseChanged,
  "minting/bootstrap_complete": bm.handleBootstrapCompleted, "branch/activated": registry.handleBranchActivated,
  "redemption/registry": registry.handleRegistryRedemption, "redemption/base_rate": registry.handleBaseRateUpdated,
  "minting/branch_paused": registry.handleBranchMintingPaused, "minting/branch_unpaused": registry.handleBranchMintingUnpaused,
};

// Topic names are not authority: only the configured emitter may mutate its
// projection. Other events are retained in ProtocolEvent for audit/history.
const roles: Record<string, keyof typeof ADDRESSES.contracts> = {
  "trove/updated": "trove_manager", "trove_manager/initialized": "trove_manager",
  "interest/delegate": "borrower_operations", "interest/batch_manager": "borrower_operations",
  "interest/batch_parameters": "borrower_operations", "interest/batch_membership": "borrower_operations",
  "collateral/deposited": "active_pool", "collateral/withdrawn": "active_pool",
  "debt/aggregate_updated": "active_pool", "interest/aggregate_minted": "active_pool",
  "interest/batch_fee_minted": "active_pool", "active_pool/shutdown": "active_pool",
  "default_pool/collateral_received": "default_pool", "default_pool/collateral_sent": "default_pool",
  "default_pool/debt_increased": "default_pool", "default_pool/debt_decreased": "default_pool",
  "stability_pool/deposit": "stability_pool", "stability_pool/offset": "stability_pool",
  "stability_pool/collateral_claimed": "stability_pool",
  "surplus/accounted": "coll_surplus_pool", "surplus/claimed": "coll_surplus_pool",
  "liquidation/batch": "branch_manager", "redemption/processed": "branch_manager",
  "risk/executed": "branch_manager", "branch/shutdown": "branch_manager",
  "branch/price_feed_failure": "branch_manager",
  "branch/oracle_failure": "branch_manager", // Historical event topic.
  "minting/pause_changed": "branch_manager",
  "minting/bootstrap_complete": "branch_manager", "branch/activated": "collateral_registry",
  "redemption/registry": "collateral_registry", "redemption/base_rate": "collateral_registry",
  "minting/branch_paused": "collateral_registry", "minting/branch_unpaused": "collateral_registry",
};

/** One identity gate for ALL financial handlers and raw protocol events.
 * SubQuery commits the projection and event marker in the same block transaction. */
export async function handleEvent(event: SorobanEvent): Promise<void> {
  const d = decodeEvent(event);
  if (!d?.eventId || !d.ledger) throw new Error("Event has no stable identity/ledger");
  const id = `${d.contractId}:${d.eventId}`;
  if (await ProtocolEvent.get(id)) return;
  const c = ADDRESSES.contracts;
  const route = await BranchContract.get(d.contractId);
  const key = eventKey(d);
  if (d.contractId === c.trove_nft || route?.role === "trove_nft") await handleTroveNftEvent(event);
  else if (d.contractId === ADDRESSES.assets.starUsdSac) await handleStarUsdSacEvent(event);
  else if (d.contractId === c.price_feed || route?.role === "price_feed") await handlePriceFeedEvent(event);
  else if (handlers[key] && (d.contractId === c[roles[key]] || route?.role === roles[key])) await handlers[key](event);
  if (d.contractId === c.trove_manager || d.contractId === c.trove_nft || route?.role === "trove_manager" || route?.role === "trove_nft") {
    const nft = d.contractId === c.trove_nft || route?.role === "trove_nft";
    const n = Number(nft ? d.data.token_id : d.topics[2]);
    if (Number.isInteger(n) && n > 0 && n <= 0xffff_ffff) {
      const branch = await ensureBranch(await branchIdFor(d.contractId));
      await RefreshRequest.create({ id: `${branch.index}:${n}`, branchId: branch.id, troveId: n, pending: true }).save();
    }
  }
  await ProtocolEvent.create({ id, contract: d.contractId, eventKey: key,
    payload: JSON.stringify({ topics: d.topics, value: d.value }, (_, v) => typeof v === "bigint" ? String(v) : v),
    ledger: d.ledger, timestamp: d.timestamp, txHash: d.txHash }).save();
}
