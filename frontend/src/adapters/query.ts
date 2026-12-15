import type { BorrowTerms } from "@/domain/borrow-limits.ts";
import { parseI128 } from "@/domain/format.ts";
import { branchLifecycle, type BranchLifecycle } from "@/domain/lifecycle.ts";
import {
  collateralRatio,
  debtCapUsage,
  liquidationPrice,
  spendableXlm,
} from "@/domain/math.ts";
import type { SanitizedDeployment } from "@/config/types.ts";

import { viewMethod } from "./clients.ts";
import { loadKnownVaults } from "./known-vaults.ts";
import { canClaimStashedCollateral, discoverWalletVaultsOnChain } from "./chain-discovery.ts";
import { discoverWalletVaults } from "./indexer.ts";
import { troveRateContext } from "./trove-rate.ts";
import { unwrapHostValue } from "./ordering-hint.ts";
import { nativeXlmFromHorizonBalances, starUsdFromHorizonBalances } from "./horizon.ts";
import { recoverWalletFromHorizonError } from "./unfunded-wallet.ts";
import { riskParam } from "./network.ts";
import { detectStarUsdTrustline, loadHorizonAccount } from "./trustline.ts";

export type TroveStatusTag =
  | "NonExistent"
  | "Active"
  | "Zombie"
  | "ClosedByOwner"
  | "ClosedByLiquidation";

export type LatestTroveView = {
  id: number;
  status: TroveStatusTag;
  entireCollateral: bigint;
  entireDebt: bigint;
  annualInterestRate: bigint;
  annualManagementFee: bigint;
  accruedForRate: bigint;
  owner: string | null;
  accruedInterest: bigint;
  accruedBatchFee: bigint;
  redistributedCollateral: bigint;
  redistributedDebt: bigint;
  lastUpdate: bigint;
  lastRateChange: bigint;
  batchManager: string | null;
};

export type DepositorView = {
  compoundedDeposit: bigint;
  collateralGain: bigint;
  yieldGain: bigint;
  stashedCollateral: bigint;
  canClaimStashed: boolean | null;
};

export type BranchSnapshot = {
  ledger: number | null;
  lifecycle: BranchLifecycle;
  mintingDebtAllowed: boolean;
  shutdownTime: bigint;
  redeemable: boolean;
  price: bigint;
  redemptionPrice: bigint;
  vaultCollateral: bigint;
  totalDebt: bigint;
  tcr: bigint;
  mcr: bigint;
  ccr: bigint;
  debtCap: bigint;
  batchBuffer: bigint;
  borrowTerms: BorrowTerms | null;
  debtCapUsage: bigint;
  activeVaults: bigint;
  spDeposits: bigint;
  spCollateral: bigint;
  minSpBalance: bigint;
  /** Smallest debt an Active vault may keep (`RiskParameters.minimum_debt`). */
  minDebt: bigint;
};

export type WalletSnapshot = {
  address: string;
  accountExists: boolean;
  totalXlm: bigint;
  spendableXlm: bigint;
  starUsd: bigint;
  subentryCount: number;
  trustlineEnabled: boolean;
  knownVaultIds: number[];
  knownVaults: LatestTroveView[];
  userCollateral: bigint;
  userDebt: bigint;
  sp: DepositorView;
  claimableSurplus: bigint;
  discovery?: { source: "indexer" | "chain" | "browser"; ledger?: number; warning?: string };
};

function tagOf(value: unknown, fallback: TroveStatusTag): TroveStatusTag {
  if (typeof value === "string") {
    return value as TroveStatusTag;
  }
  if (value && typeof value === "object" && "tag" in value) {
    return String((value as { tag: string }).tag) as TroveStatusTag;
  }
  return fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return {};
}

function optionalAddress(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.value === "string") {
      return record.value;
    }
  }
  return null;
}

export async function fetchBranchSnapshot(
  config: SanitizedDeployment,
): Promise<BranchSnapshot> {
  const bm = config.contracts.branch_manager;
  const tm = config.contracts.trove_manager;
  const ap = config.contracts.active_pool;
  const dp = config.contracts.default_pool;
  const sp = config.contracts.stability_pool;

  const [
    mintingDebtAllowed,
    shutdownTime,
    quote,
    activeColl,
    borrowTerms,
    defaultColl,
    activeCount,
    spDeposits,
    spCollateral,
  ] = await Promise.all([
    viewMethod<boolean>(config, bm, "minting_debt_allowed"),
    viewMethod<unknown>(config, bm, "shutdown_time").then((v) => parseI128(v)),
    viewMethod<unknown>(config, bm, "redemption_state").then((v) => asRecord(unwrapHostValue(v))),
    viewMethod<unknown>(config, ap, "accounted_collateral").then((v) => parseI128(v)),
    // A quote failure should hide Max, not break the entire market or wallet.
    viewMethod<unknown>(config, ap, "aggregate_debt_state").then((value): BorrowTerms => {
      const state = asRecord(unwrapHostValue(value));
      return {
        recordedDebt: parseI128(state.recorded_debt),
        weightedDebt: parseI128(state.weighted_debt_sum),
        weightedBatchFee: parseI128(state.weighted_batch_fee_sum),
        principal: parseI128(state.total_debt_taken),
        feePeriod: riskParam(config, "upfront_interest_period"),
      };
    }).catch(() => null),
    viewMethod<unknown>(config, dp, "accounted_collateral").then((v) => parseI128(v)),
    viewMethod<unknown>(config, tm, "active_count").then((v) => parseI128(v)),
    viewMethod<unknown>(config, sp, "total_deposits").then((v) => parseI128(v)),
    viewMethod<unknown>(config, sp, "collateral_balance").then((v) => parseI128(v)),
  ]);

  // A committed shutdown returns zero in redemption_state; fetch its current unwind quote.
  const shutdownPrice = shutdownTime > 0n
    ? parseI128(await viewMethod<unknown>(config, bm, "shutdown_price"))
    : undefined;
  const price = shutdownPrice ?? parseI128(quote.price);
  const redemptionPrice = shutdownPrice ?? (quote.new_shutdown === true
    ? price
    : parseI128(await viewMethod<unknown>(config, bm, "redemption_price")));
  const vaultCollateral = activeColl + defaultColl;
  const totalDebt = parseI128(quote.total_debt);
  const redeemable = quote.redeemable === true;
  const tcr = totalDebt === 0n
    ? (1n << 127n) - 1n
    : collateralRatio(vaultCollateral, totalDebt, price);
  const mcr = riskParam(config, "minimum_collateral_ratio");
  const ccr = riskParam(config, "critical_collateral_ratio");
  const debtCap = riskParam(config, "debt_cap");
  const lifecycle = branchLifecycle({ mintingDebtAllowed, shutdownTime });

  return {
    ledger: null,
    lifecycle,
    mintingDebtAllowed,
    shutdownTime,
    redeemable,
    price,
    redemptionPrice,
    vaultCollateral,
    totalDebt,
    tcr,
    mcr,
    ccr,
    debtCap,
    batchBuffer: riskParam(config, "batch_collateral_ratio_buffer"),
    borrowTerms,
    debtCapUsage: debtCapUsage(borrowTerms?.principal ?? totalDebt, debtCap),
    activeVaults: activeCount,
    spDeposits,
    spCollateral,
    minSpBalance: riskParam(config, "minimum_stability_pool_balance"),
    minDebt: riskParam(config, "minimum_debt"),
  };
}

export async function fetchLatestTrove(
  config: SanitizedDeployment,
  troveId: number,
): Promise<LatestTroveView> {
  const raw = asRecord(
    unwrapHostValue(
      await viewMethod<unknown>(config, config.contracts.trove_manager, "latest_trove", {
        trove_id: troveId,
      }),
    ),
  );
  const trove = asRecord(raw.trove);
  let owner: string | null = null;
  try {
    const ownerRaw = unwrapHostValue(
      await viewMethod<unknown>(config, config.contracts.trove_nft, "owner_of", {
        token_id: troveId,
      }),
    );
    owner = typeof ownerRaw === "string" ? ownerRaw : String(ownerRaw);
  } catch {
    owner = null;
  }
  return {
    id: Number(trove.id ?? troveId),
    status: tagOf(trove.status, "NonExistent"),
    entireCollateral: parseI128(raw.entire_collateral ?? trove.collateral ?? 0),
    entireDebt: parseI128(raw.entire_debt ?? trove.debt ?? 0),
    ...await troveRateContext(config, trove, parseI128(raw.accrued_interest ?? 0)),
    owner,
    accruedInterest: parseI128(raw.accrued_interest ?? 0),
    accruedBatchFee: parseI128(raw.accrued_batch_management_fee ?? 0),
    redistributedCollateral: parseI128(raw.redistributed_collateral_gain ?? 0),
    redistributedDebt: parseI128(raw.redistributed_debt_gain ?? 0),
    lastUpdate: parseI128(trove.updated_at ?? 0),
    lastRateChange: parseI128(trove.last_rate_change_at ?? 0),
    batchManager: optionalAddress(unwrapHostValue(trove.batch_manager)),
  };
}

export async function fetchWalletSnapshot(
  config: SanitizedDeployment,
  address: string,
): Promise<WalletSnapshot> {
  let knownVaultIds = loadKnownVaults(config.network.name, address);
  let discovery: WalletSnapshot["discovery"] | undefined;
  const merge = (ids: number[]) => {
    knownVaultIds = [...new Set([...knownVaultIds, ...ids])].sort((a, b) => a - b);
  };
  if (config.indexer) {
    try {
      const indexed = await discoverWalletVaults(config, address);
      merge(indexed.ids);
      discovery = { source: "indexer", ledger: indexed.ledger };
    } catch {
      // Fall through to reading the contracts directly.
    }
  }
  if (!discovery) {
    try {
      const onChain = await discoverWalletVaultsOnChain(config, address);
      merge(onChain.ids);
      discovery = { source: "chain", ledger: onChain.ledger,
        warning: "The indexer is unavailable or behind, so your vaults were found by reading the contracts directly." };
    } catch {
      discovery = { source: "browser",
        warning: "The indexer is unavailable or behind and the contracts could not be scanned, so only vaults remembered in this browser are shown. Your vaults and funds are unaffected." };
    }
  }
  let horizon;
  try {
    horizon = await loadHorizonAccount(config, address);
  } catch (error) {
    return { ...recoverWalletFromHorizonError(error, address, knownVaultIds), discovery };
  }

  const [xlm, starUsd, trustline, spRaw, surplus] = await Promise.all([
    viewMethod<unknown>(config, config.assets.native_xlm_sac, "balance", { id: address }).catch(
      () => 0n,
    ),
    viewMethod<unknown>(config, config.assets.star_usd.sac, "balance", { id: address }).catch(
      () => 0n,
    ),
    detectStarUsdTrustline(config, address),
    viewMethod<unknown>(config, config.contracts.stability_pool, "depositor", {
      account: address,
    }).catch(() => ({})),
    viewMethod<unknown>(config, config.contracts.coll_surplus_pool, "claimable", {
      account: address,
    }).catch(() => 0n),
  ]);

  const knownVaults: LatestTroveView[] = [];
  let failedReads = 0;
  // Bound RPC concurrency rather than firing one request per discovered vault.
  for (let offset = 0; offset < knownVaultIds.length; offset += 4) {
    const results = await Promise.allSettled(knownVaultIds.slice(offset, offset + 4)
      .map((id) => fetchLatestTrove(config, id)));
    for (const result of results) {
      if (result.status === "fulfilled") knownVaults.push(result.value);
      else failedReads += 1;
    }
  }
  if (failedReads) discovery = { ...discovery, warning: `${failedReads} vault reads failed; displayed totals are incomplete.` };

  const owned = knownVaults.filter((vault) => vault.owner === address);
  const sp = asRecord(unwrapHostValue(spRaw));
  const compoundedDeposit = parseI128(sp.compounded_deposit ?? 0);
  const stashedCollateral = parseI128(sp.stashed_collateral ?? 0);
  const canClaimStashed = stashedCollateral > 0n && compoundedDeposit === 0n
    ? await canClaimStashedCollateral(config, address).catch(() => null)
    : false;
  const sacXlm = parseI128(xlm);
  const horizonXlm = nativeXlmFromHorizonBalances(horizon.balances);
  const totalXlm = sacXlm > horizonXlm ? sacXlm : horizonXlm;
  let sacStarUsd = 0n;
  try {
    sacStarUsd = parseI128(starUsd);
  } catch {
    sacStarUsd = 0n;
  }
  const horizonStarUsd = starUsdFromHorizonBalances(horizon.balances);
  return {
    address,
    accountExists: true,
    totalXlm,
    spendableXlm: spendableXlm(totalXlm, horizon.subentry_count),
    starUsd: sacStarUsd > horizonStarUsd ? sacStarUsd : horizonStarUsd,
    subentryCount: horizon.subentry_count,
    trustlineEnabled: trustline.enabled,
    knownVaultIds,
    knownVaults,
    discovery,
    userCollateral: owned.reduce((sum, vault) => sum + vault.entireCollateral, 0n),
    userDebt: owned.reduce((sum, vault) => sum + vault.entireDebt, 0n),
    sp: {
      compoundedDeposit,
      collateralGain: parseI128(sp.collateral_gain ?? 0),
      yieldGain: parseI128(sp.yield_gain ?? 0),
      stashedCollateral,
      canClaimStashed,
    },
    claimableSurplus: parseI128(surplus),
  };
}

export function vaultRatioAndLiq(
  vault: LatestTroveView,
  price: bigint,
  mcr: bigint,
): { ratio: bigint; liqPrice: bigint } {
  return {
    ratio: collateralRatio(vault.entireCollateral, vault.entireDebt, price),
    liqPrice: liquidationPrice(vault.entireCollateral, vault.entireDebt, mcr),
  };
}
