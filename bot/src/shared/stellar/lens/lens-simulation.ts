import { Account, BASE_FEE, Contract, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";

import type { RpcEndpoint } from "../rpc-pool.js";
import { LensCallError } from "./lens-guard.js";

/**
 * What one lens simulation returns: the contract's result and the ledger it was run against, or the
 * RPC's account of why the simulation failed. A simulation that fails is the lens's fault (a budget
 * overrun, a wrong contract), not the endpoint's, so it is a value here and never trips the pool's
 * circuit breaker; only a transport failure throws.
 */
export type LensSimulation =
  | {
      kind: "ok";
      retval: xdr.ScVal;
      /** The RPC's latest ledger for this simulation, replacing a separate ledger read. */
      latestLedger: number;
    }
  | { kind: "failed"; reason: string };

/**
 * One `simulateTransaction` of a lens view, from the viewer at sequence 0 (a simulation does not
 * check the source sequence, so no `getAccount` is needed). Never signed, never submitted.
 */
export async function simulateLensView(
  endpoint: RpcEndpoint,
  viewerPublicKey: string,
  networkPassphrase: string,
  lensContractId: string,
  method: "liquidation_view" | "redemption_view",
  args: readonly xdr.ScVal[],
): Promise<LensSimulation> {
  const transaction = new TransactionBuilder(new Account(viewerPublicKey, "0"), {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(new Contract(lensContractId).call(method, ...args))
    .setTimeout(0)
    .build();
  const simulation = await endpoint.server.simulateTransaction(transaction);
  if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
    const reason = rpc.Api.isSimulationError(simulation) ? simulation.error : "missing result";
    return { kind: "failed", reason: `lens ${method} simulation failed: ${reason}` };
  }
  return { kind: "ok", retval: simulation.result.retval, latestLedger: simulation.latestLedger };
}

/** The ok result of a lens simulation, or the failure as the guard's `LensCallError`. */
export function requireLensResult(simulation: LensSimulation): {
  retval: xdr.ScVal;
  latestLedger: number;
} {
  if (simulation.kind === "failed") throw new LensCallError(simulation.reason);
  return { retval: simulation.retval, latestLedger: simulation.latestLedger };
}
