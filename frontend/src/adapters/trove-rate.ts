import type { SanitizedDeployment } from "@/config/types.ts";
import { parseI128 } from "@/domain/format.ts";
import { viewMethod } from "./clients.ts";
import { unwrapHostValue } from "./ordering-hint.ts";

/** Batched troves keep a stale per-trove rate; latest_batch owns their rate. */
export async function effectiveTroveRate(config: SanitizedDeployment, trove: Record<string, unknown>): Promise<bigint> {
  const manager = unwrapHostValue(trove.batch_manager);
  if (manager === null || manager === undefined) return parseI128(trove.annual_interest_rate);
  if (typeof manager !== "string") throw new Error("Invalid batch manager");
  const latest = unwrapHostValue(await viewMethod(config, config.contracts.trove_manager, "latest_batch", { manager })) as { batch: { annual_interest_rate: unknown } };
  return parseI128(latest.batch.annual_interest_rate);
}
