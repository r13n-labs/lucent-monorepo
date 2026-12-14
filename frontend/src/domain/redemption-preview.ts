import { formatStarUsd, formatToken, formatUsd, parseI128 } from "./format.ts";

export function formatRedemptionQuotePrice(price: bigint): string {
  return `${formatUsd(price)} USD / XLM`;
}

export type RedemptionAmounts = {
  requested: bigint;
  redeemed: bigint;
  collateralSent: bigint;
  collateralFee: bigint;
};

export function parseRedemptionResult(raw: unknown): RedemptionAmounts {
  const record =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    requested: parseI128(record.requested_debt ?? 0),
    redeemed: parseI128(record.redeemed_debt ?? 0),
    collateralSent: parseI128(record.collateral_sent ?? 0),
    collateralFee: parseI128(record.collateral_fee ?? 0),
  };
}

export function redemptionRefund(amounts: RedemptionAmounts): bigint {
  return amounts.requested > amounts.redeemed
    ? amounts.requested - amounts.redeemed
    : 0n;
}

export function formatRedemptionPreview(
  raw: unknown,
): Array<{ label: string; value: string }> {
  const amounts = parseRedemptionResult(raw);
  const refund = redemptionRefund(amounts);
  return [
    { label: "Requested", value: `${formatStarUsd(amounts.requested)} starUSD` },
    { label: "Burned", value: `${formatStarUsd(amounts.redeemed)} starUSD` },
    { label: "Refunded", value: `${formatStarUsd(refund)} starUSD` },
    { label: "XLM received", value: `${formatToken(amounts.collateralSent)} XLM` },
    { label: "Fee", value: `${formatToken(amounts.collateralFee)} XLM` },
  ];
}
