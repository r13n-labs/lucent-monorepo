import type { SanitizedDeployment } from "@/config/types.ts";
import { parseI128 } from "@/domain/format.ts";
import { viewMethod } from "./clients.ts";
import { unwrapHostValue } from "./ordering-hint.ts";

/** Batched troves keep a stale per-trove rate; latest_batch owns their rate. */
export async function troveRateContext(
  config: SanitizedDeployment, trove: Record<string, unknown>, accruedInterest: bigint,
) {
  const manager = unwrapHostValue(trove.batch_manager);
  if (manager === null || manager === undefined) {
    return {
      annualInterestRate: parseI128(trove.annual_interest_rate),
      accruedForRate: accruedInterest,
      annualManagementFee: 0n,
    };
  }
  if (typeof manager !== "string") throw new Error("Invalid batch manager");
  const latest = unwrapHostValue(
    await viewMethod(config, config.contracts.trove_manager, "latest_batch", { manager }),
  ) as { batch: Record<string, unknown>; accrued_interest: unknown; accrued_management_fee: unknown };
  return {
    annualInterestRate: parseI128(latest.batch.annual_interest_rate),
    annualManagementFee: parseI128(latest.batch.annual_management_fee ?? 0),
    accruedForRate: parseI128(latest.accrued_interest ?? 0) + parseI128(latest.accrued_management_fee ?? 0),
  };
}

export async function effectiveTroveRate(config: SanitizedDeployment, trove: Record<string, unknown>): Promise<bigint> {
  return (await troveRateContext(config, trove, 0n)).annualInterestRate;
}
