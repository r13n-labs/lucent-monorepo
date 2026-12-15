import { useCallback, useLayoutEffect, useReducer, useRef } from "react";

import type { AssembledMutation } from "@/adapters/transactions.ts";
import { submitAssembled } from "@/adapters/transactions.ts";
import {
  DUPLICATE_SUBMIT_ERROR,
  hasTxHash,
  initialTxState,
  reduceTx,
} from "@/domain/tx-machine.ts";
import {
  dismissSimulation,
  toastConfirmed,
  toastConfirming,
  toastDuplicateSubmit,
  toastFailed,
  toastSimulationFailed,
  toastSimulationReady,
  toastSimulating,
  toastSubmitted,
} from "@/lib/tx-toast.ts";
import { useProtocol } from "@/state/protocol.tsx";

export const NETWORK_CHANGED_ERROR =
  "The network changed after this transaction was simulated. Simulate it again.";

// A prepared transaction belongs to one wallet, deployment and set of form inputs.
// Callers supply scalar values, so a normal rerender does not discard a simulation.
export function useTxFlow(
  onRefresh: () => Promise<void>,
  inputs: readonly (string | number | boolean | null | undefined)[],
) {
  const [state, dispatch] = useReducer(reduceTx, initialTxState());
  const assembledRef = useRef<AssembledMutation | null>(null);
  // The deployment a simulation was built for; signing must happen on the same one.
  const { config, address, wrongNetwork, beginTx } = useProtocol();
  const fingerprint = config?.fingerprint ?? null;
  const simulatedForRef = useRef<string | null>(null);

  const key = JSON.stringify([fingerprint, address, wrongNetwork, ...inputs]);
  const current = useRef(key);
  const generation = useRef(0);
  const submitting = useRef(false);
  const simulationToast = useRef<string | undefined>(undefined);

  const invalidate = useCallback(() => {
    generation.current++;
    assembledRef.current = null;
    if (simulationToast.current) dismissSimulation(simulationToast.current);
    simulationToast.current = undefined;
  }, []);

  useLayoutEffect(() => {
    // Cleanup also runs on unmount. An old RPC response must never re-enable
    // confirmation, even after editing the inputs back to their original values.
    if (current.current !== key) {
      current.current = key;
      dispatch({ type: "edit" });
    }
    return invalidate;
  }, [invalidate, key]);

  const simulate = useCallback(async (factory: () => Promise<AssembledMutation>) => {
    if (current.current !== key || submitting.current) return false;
    if (wrongNetwork) {
      toastFailed(NETWORK_CHANGED_ERROR);
      return false;
    }
    invalidate();
    const request = generation.current;
    const toastId = toastSimulating();
    simulationToast.current = toastId;
    dispatch({ type: "simulate" });
    simulatedForRef.current = fingerprint;
    try {
      const assembled = await factory();
      if (generation.current !== request) return false;
      assembledRef.current = assembled;
      dispatch({ type: "simulation_ok", simulation: assembled.result });
      toastSimulationReady(toastId);
      return true;
    } catch (error) {
      if (generation.current !== request) return false;
      simulationToast.current = undefined;
      const message = error instanceof Error ? error.message : String(error);
      dispatch({ type: "simulation_fail", error: message });
      toastSimulationFailed(message, toastId);
      return false;
    }
  }, [fingerprint, invalidate, key, wrongNetwork]);

  const confirm = useCallback(async () => {
    if (current.current !== key || submitting.current) return null;
    if (hasTxHash(state)) {
      dispatch({ type: "submit", hash: "ignored" });
      toastDuplicateSubmit();
      return null;
    }
    if (simulatedForRef.current !== null && simulatedForRef.current !== fingerprint) {
      dispatch({ type: "failed", error: NETWORK_CHANGED_ERROR });
      toastFailed(NETWORK_CHANGED_ERROR);
      return null;
    }
    const assembled = assembledRef.current;
    if (!assembled) {
      const message = "Simulate immediately before requesting a wallet signature.";
      dispatch({ type: "failed", error: message });
      toastFailed(message);
      return null;
    }
    // Consume the review synchronously, before React paints the pending state.
    invalidate();
    const request = generation.current;
    submitting.current = true;
    const toastId = toastConfirming();
    dispatch({ type: "confirm" });
    const settle = beginTx();
    try {
      const { hash, result } = await submitAssembled(assembled);
      toastSubmitted(hash, toastId);
      toastConfirmed(hash);
      const sameForm = generation.current === request;
      if (sameForm) {
        dispatch({ type: "submit_ok", hash });
        dispatch({ type: "confirmed" });
      }
      // A successful close changes the vault status during refresh. Preserve its
      // receipt even though the old form is now gone.
      await onRefresh().catch((error) => console.warn("Post-confirmation refresh failed", error));
      if (generation.current === request) dispatch({ type: "refresh_done" });
      return sameForm ? { hash, result } : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (generation.current === request) dispatch({ type: "failed", error: message });
      toastFailed(message, toastId);
      return null;
    } finally {
      submitting.current = false;
      settle();
    }
  }, [beginTx, fingerprint, invalidate, key, onRefresh, state]);

  const reset = useCallback(() => {
    invalidate();
    dispatch({ type: "reset" });
  }, [invalidate]);

  return {
    state,
    /** @deprecated Preview is folded into simulate; kept as a no-op for older call sites. */
    preview: () => {
      dispatch({ type: "preview" });
    },
    simulate,
    confirm,
    reset,
    duplicateBlocked: hasTxHash(state),
  };
}

export { DUPLICATE_SUBMIT_ERROR };
