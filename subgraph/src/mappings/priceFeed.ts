import type { SorobanEvent } from "@subql/types-stellar";

import { PriceFeedPrice } from "../types";
import { asBigInt, asRecord, decodeEvent } from "../decode/scval";
import { branchIdFor, ensureBranch, saveBranch } from "./common";

/**
 * Price-feed quotes, scaled by PRICE_SCALE (1e14).
 *
 * The testnet mock emits `oracle/price` with a flat { price, updated_at }; the
 * production price feed emits `price_feed/price_accepted` wrapping a PriceData struct.
 * Both are handled here since the datasource filters only on contractId.
 */
export async function handlePriceFeedEvent(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;

  const name = String(decoded.topics[1] ?? "");
  let price: bigint | null = null;
  let updatedAt = 0n;

  if (name === "price") {
    price = asBigInt(decoded.data.price);
    updatedAt = asBigInt(decoded.data.updated_at);
  } else if (name === "price_accepted") {
    const data = asRecord(decoded.data.price);
    price = asBigInt(data.price);
    updatedAt = asBigInt(data.updated_at);
  } else if (name === "initialized") {
    const initial = asRecord(decoded.data.initial_price);
    price = asBigInt(initial.price ?? decoded.data.initial_price);
    updatedAt = asBigInt(initial.updated_at ?? decoded.data.updated_at);
  } else {
    return;
  }

  if (price === null || price <= 0n) return;

  const record = PriceFeedPrice.create({
    id: `${decoded.contractId}:${decoded.ledger}`,
    priceFeed: decoded.contractId,
    price,
    updatedAt,
    ledger: decoded.ledger,
    timestamp: decoded.timestamp,
  });
  await record.save();

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.lastPrice = price;
  branch.lastPriceAt = updatedAt;
  await saveBranch(branch, decoded);
}
