import type { SanitizedDeployment } from "@/config/types.ts";
import { parseI128 } from "@/domain/format.ts";
import { RATE_DECIMALS } from "@/domain/precision.ts";

import { viewMethod } from "./clients.ts";
import { unwrapHostValue } from "./ordering-hint.ts";

export type PriceFeedQuote = {
  /** Source price converted to RATE_SCALE (1e14), the scale the branch uses. */
  price: bigint;
  /** Source publication time, unix seconds. */
  timestamp: number;
  /** Maximum age across configured sources, in seconds. */
  maxAge: number;
  redemptionPrice?: bigint;
  mode?: string;
};

type Source = { oracle: string; query_asset: unknown; decimals: unknown; max_age?: unknown };

/**
 * The production price feed's live quote. Its own
 * `last_good_price` only moves when a transaction accepts a price, so it can be
 * days old while the source is live.
 */
export async function fetchPriceFeedQuote(
  config: SanitizedDeployment,
): Promise<PriceFeedQuote | null> {
  // The normalized price-feed role can point to either implementation.
  const priceFeed = config.contracts.price_feed;
  const source = unwrapHostValue(await viewMethod<unknown>(config, priceFeed, "primary")) as Source;
  if (source.max_age !== undefined) {
    const quote = unwrapHostValue(await viewMethod<unknown>(config, priceFeed, "quote_prices")) as {
      price: { price: unknown; updated_at: unknown };
      redemption_price: { price: unknown; updated_at: unknown };
      mode: string | { tag: string };
    };
    return {
      price: parseI128(quote.price.price),
      redemptionPrice: parseI128(quote.redemption_price.price),
      timestamp: Number(quote.price.updated_at),
      maxAge: Number(unwrapHostValue(await viewMethod<unknown>(config, priceFeed, "max_age"))),
      mode: typeof quote.mode === "string" ? quote.mode : quote.mode.tag,
    };
  }
  const maxAge = unwrapHostValue(await viewMethod<unknown>(config, priceFeed, "source_max_age"));
  const latest = unwrapHostValue(
    await viewMethod<unknown>(config, source.oracle, "lastprice", { asset: source.query_asset }),
  ) as { price: unknown; timestamp: unknown } | null | undefined;
  if (!latest) {
    return null;
  }
  return {
    price: toRateScale(parseI128(latest.price), Number(source.decimals)),
    timestamp: Number(latest.timestamp),
    maxAge: Number(maxAge),
  };
}

function toRateScale(value: bigint, decimals: number): bigint {
  const shift = RATE_DECIMALS - decimals;
  return shift >= 0 ? value * 10n ** BigInt(shift) : value / 10n ** BigInt(-shift);
}
