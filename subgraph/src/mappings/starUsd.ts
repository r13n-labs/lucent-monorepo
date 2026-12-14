import type { SorobanEvent } from "@subql/types-stellar";

import { ProtocolStat } from "../types";
import { asBigInt, decodeEvent } from "../decode/scval";
import { ADDRESSES } from "../config";
import { ensureToken } from "./common";

const GLOBAL = "global";

/**
 * starUSD supply.
 *
 * `star_usd_controller` emits no events of its own — it calls mint/burn on the
 * Stellar Asset Contract — so supply is only observable as standard SAC events
 * on the starUSD asset contract.
 *
 * SAC payload shape has changed across protocol versions (the amount is
 * sometimes the bare i128 value, sometimes a map field), so the amount is read
 * defensively from either shape. Both must go through `asBigInt` on the
 * *decoded native* value — a raw, un-decoded ScVal always falls through
 * `asBigInt` to its 0n fallback (it is neither bigint, number, nor string).
 */
function amountOf(data: Record<string, unknown>, nativeValue: unknown): bigint {
  if (typeof data.amount !== "undefined") return asBigInt(data.amount);
  return asBigInt(nativeValue);
}

export async function handleStarUsdSacEvent(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;

  const name = String(decoded.topics[0] ?? "");
  if (name !== "mint" && name !== "burn" && name !== "clawback") return;

  await ensureToken(ADDRESSES.assets.starUsdSac, true);

  let stat = await ProtocolStat.get(GLOBAL);
  if (!stat) {
    stat = ProtocolStat.create({
      id: GLOBAL,
      observedSupplyDelta: 0n,
      totalBranches: 1,
      indexerBootstrapped: false,
      updatedAtLedger: decoded.ledger,
      updatedAt: decoded.timestamp,
    });
  }

  const amount = amountOf(decoded.data, decoded.value);
  if (name === "mint") {
    stat.observedSupplyDelta += amount;
  } else {
    stat.observedSupplyDelta -= amount;
  }

  stat.updatedAtLedger = decoded.ledger;
  stat.updatedAt = decoded.timestamp;
  await stat.save();
}
