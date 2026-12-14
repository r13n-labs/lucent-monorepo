import { formatPercent, formatStarUsd, formatToken, formatUsd } from "./format.ts";
import { collateralRatio, liquidationPrice, usdValue } from "./math.ts";

export type VaultDisplayFields = {
  owner: string | null;
  entireCollateral: bigint;
  entireDebt: bigint;
  annualInterestRate: bigint;
  accruedInterest: bigint;
  accruedBatchFee: bigint;
  redistributedCollateral: bigint;
  redistributedDebt: bigint;
  lastUpdate: bigint;
  lastRateChange: bigint;
  batchManager: string | null;
};

export type DisplayMetric = {
  label: string;
  value: string;
  hint?: string;
};

export type VaultHeroStats = {
  collateral: string;
  collateralUsd: string;
  debt: string;
  collateralRatio: string;
  interestRate: string;
  liquidationPrice: string;
};

/** Primary position numbers shown above the fold on the vault detail page. */
export function vaultHeroStats(
  vault: VaultDisplayFields,
  price: bigint,
  mcr: bigint,
): VaultHeroStats {
  const ratio = collateralRatio(vault.entireCollateral, vault.entireDebt, price);
  const liqPrice = liquidationPrice(vault.entireCollateral, vault.entireDebt, mcr);
  return {
    collateral: `${formatToken(vault.entireCollateral)} XLM`,
    collateralUsd: `${formatUsd(usdValue(vault.entireCollateral, price))} USD`,
    debt: `${formatStarUsd(vault.entireDebt)} starUSD`,
    collateralRatio: `${formatPercent(ratio)}%`,
    interestRate: `${formatPercent(vault.annualInterestRate)}%`,
    liquidationPrice: `${formatUsd(liqPrice)} USD / XLM`,
  };
}

/** Secondary accounting fields, shown under a details disclosure. */
export function vaultDetailMetrics(vault: VaultDisplayFields): DisplayMetric[] {
  return [
    {
      label: "NFT owner",
      value: vault.owner ?? "unknown",
      hint: "Stellar account that currently owns this vault NFT.",
    },
    {
      label: "Accrued interest",
      value: `${formatStarUsd(vault.accruedInterest)} starUSD`,
      hint: "Interest already accrued but not yet fully reflected in redistributions.",
    },
    {
      label: "Batch management fee",
      value: `${formatStarUsd(vault.accruedBatchFee)} starUSD`,
      hint: "Fee accrued while this vault is managed by a batch manager.",
    },
    {
      label: "Pending collateral gains",
      value: `${formatToken(vault.redistributedCollateral)} XLM`,
      hint: "Collateral redistributed to this vault that has not been applied yet.",
    },
    {
      label: "Pending debt gains",
      value: `${formatStarUsd(vault.redistributedDebt)} starUSD`,
      hint: "Debt redistributed to this vault that has not been applied yet.",
    },
    {
      label: "Last update",
      value: vault.lastUpdate.toString(10),
      hint: "Ledger timestamp of the last interest or accounting update for this vault.",
    },
    {
      label: "Last rate change",
      value: vault.lastRateChange.toString(10),
      hint: "Ledger timestamp of the most recent interest-rate change.",
    },
    {
      label: "Batch manager",
      value: vault.batchManager ?? "none",
      hint: "Optional manager that can adjust this vault within batch constraints.",
    },
  ];
}

/** Full metric list for tests and dense readouts. */
export function vaultSummaryMetrics(
  vault: VaultDisplayFields,
  price: bigint,
  mcr: bigint,
): DisplayMetric[] {
  const hero = vaultHeroStats(vault, price, mcr);
  return [
    {
      label: "NFT owner",
      value: vault.owner ?? "unknown",
      hint: "Stellar account that currently owns this vault NFT.",
    },
    {
      label: "Entire collateral",
      value: hero.collateral,
      hint: "Total XLM backing this vault, including pending redistribution gains.",
    },
    {
      label: "Entire debt",
      value: hero.debt,
      hint: "Total starUSD this vault owes, including accrued interest and fees.",
    },
    {
      label: "Annual interest rate",
      value: hero.interestRate,
      hint: "Interest rate charged on this vault’s debt, expressed annually.",
    },
    {
      label: "Collateral ratio",
      value: hero.collateralRatio,
      hint: "Collateral value divided by debt at the current price feed quote. Higher is safer.",
    },
    {
      label: "Liquidation price",
      value: hero.liquidationPrice,
      hint: "XLM price at which this vault would reach the minimum collateral ratio.",
    },
    ...vaultDetailMetrics(vault).filter((metric) => metric.label !== "NFT owner"),
  ];
}
