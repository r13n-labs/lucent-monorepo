import type { WalletSnapshot } from "./query.ts";
import { isHorizonNotFound } from "./horizon.ts";

export function emptyUnfundedWallet(address: string, knownVaultIds: number[]): WalletSnapshot {
  return {
    address,
    accountExists: false,
    totalXlm: 0n,
    spendableXlm: 0n,
    starUsd: 0n,
    subentryCount: 0,
    trustlineEnabled: false,
    knownVaultIds,
    knownVaults: [],
    userCollateral: 0n,
    userDebt: 0n,
    sp: {
      compoundedDeposit: 0n,
      collateralGain: 0n,
      yieldGain: 0n,
      stashedCollateral: 0n,
      canClaimStashed: false,
    },
    claimableSurplus: 0n,
  };
}

export function recoverWalletFromHorizonError(
  error: unknown,
  address: string,
  knownVaultIds: number[],
): WalletSnapshot {
  if (isHorizonNotFound(error)) {
    return emptyUnfundedWallet(address, knownVaultIds);
  }
  throw error;
}
