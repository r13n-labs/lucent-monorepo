import type { xdr } from "@stellar/stellar-base";
import { ContractObservation } from "../types";
import { sampleView } from "./views";

export type AccountRead = { contract: string; method: string; argument: string; args: xdr.ScVal[] };
/** Optional known-account/delegate reads. Never block discovery or synthesize
 * zero on failure. Rotation avoids always spending the budget on the first ID. */
export async function sampleAccountViews(tasks: AccountRead[], ledger: number, deadline: number): Promise<void> {
  if (!tasks.length) return;
  const offset = ledger % tasks.length;
  const ordered = [...tasks.slice(offset), ...tasks.slice(0, offset)];
  for (let i = 0; i < ordered.length && Date.now() < deadline; i += 4) {
    await Promise.all(ordered.slice(i, i + 4).map(async task => {
      const id = `${task.contract}:${task.method}:${task.argument}`;
      const row = await ContractObservation.get(id) ?? ContractObservation.create({ id,
        contract: task.contract, method: task.method, observedAt: new Date(0) });
      try {
        const result = await sampleView(task.contract, task.method, task.args, Math.max(1, deadline - Date.now()));
        row.value = JSON.stringify(result.value ?? null, (_, v) => typeof v === "bigint" ? String(v) : v);
        row.observedLedger = result.ledger; row.observedAt = new Date(); row.error = undefined;
      } catch (error) { row.error = String(error).slice(0, 1500); }
      await row.save();
    }));
  }
}
