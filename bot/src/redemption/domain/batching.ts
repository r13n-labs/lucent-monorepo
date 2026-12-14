import { z } from "zod";

// Encoding range, not a protocol or resource-based cap. The bot submits finite counts.
export const U32_MAX = 0xffff_ffff;
export const redemptionIterations = z.number().int().min(1).max(U32_MAX);

export class RedemptionResourceError extends Error {}

export function checkRedemptionResources(message: string): void {
  if (
    /Error\(Budget,\s*ExceededLimit\)|RESOURCE_LIMIT_EXCEEDED|transaction resource limits/i.test(
      message,
    )
  )
    throw new RedemptionResourceError(message);
}

export function redemptionBatchLimit(limit: number, branches = 1): number {
  redemptionIterations.parse(limit);
  // Profit/swap accounting currently supports one collateral per transaction.
  return branches === 1 ? limit : 1;
}

export async function withRedemptionBatch<T>(
  limit: number,
  prepare: (iterations: number) => Promise<T>,
): Promise<T> {
  let iterations = redemptionBatchLimit(limit);
  for (;;) {
    try {
      return await prepare(iterations);
    } catch (error) {
      // Never retry authorization, economics, restoration or transport errors as smaller batches.
      if (iterations === 1 || !(error instanceof RedemptionResourceError)) throw error;
      iterations = Math.floor(iterations / 2);
    }
  }
}
