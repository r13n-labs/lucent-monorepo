import { NotFoundError } from "@stellar/stellar-sdk";

import type { SanitizedDeployment } from "@/config/types.ts";
import { parseToken } from "@/domain/format.ts";

import { fundAddress } from "./faucet.ts";

export function nativeXlmFromHorizonBalances(
  balances: Array<{ asset_type: string; balance: string }>,
): bigint {
  const native = balances.find((entry) => entry.asset_type === "native");
  if (!native) {
    return 0n;
  }
  return parseToken(native.balance);
}

export function starUsdFromHorizonBalances(
  balances: Array<{ asset_type: string; asset_code?: string; balance: string }>,
  code = "starUSD",
): bigint {
  const entry = balances.find(
    (balance) => balance.asset_type !== "native" && balance.asset_code === code,
  );
  if (!entry) {
    return 0n;
  }
  return parseToken(entry.balance);
}

export function isHorizonNotFound(error: unknown): boolean {
  if (error instanceof NotFoundError) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as {
    name?: string;
    constructor?: { name?: string };
    response?: { status?: number };
    status?: number;
  };
  if (err.name === "NotFoundError" || err.constructor?.name === "NotFoundError") {
    return true;
  }
  return err.response?.status === 404 || err.status === 404;
}

export async function fundWithFriendbot(
  config: SanitizedDeployment,
  address: string,
): Promise<void> {
  if (!config.flags.local_network || !config.network.friendbot_url) {
    throw new Error("Friendbot is only available on the local development network.");
  }
  await fundAddress(config.network.friendbot_url, address);
}
