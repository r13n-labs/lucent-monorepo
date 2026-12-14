import { useCallback, useReducer, useRef } from "react";

import type { AssembledMutation } from "@/adapters/transactions.ts";
import { submitAssembled } from "@/adapters/transactions.ts";
import {
  DUPLICATE_SUBMIT_ERROR,
  hasTxHash,
  initialTxState,
  reduceTx,
} from "@/domain/tx-machine.ts";
import {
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

export function useTxFlow(onRefresh: () => Promise<void>) {
  const [state, dispatch] = useReducer(reduceTx, initialTxState());
  const assembledRef = useRef<AssembledMutation | null>(null);
  // The deployment a simulation was built for; signing must happen on the same one.
  const { config, beginTx } = useProtocol();
  const fingerprint = config?.fingerprint ?? null;
  const simulatedForRef = useRef<string | null>(null);

  const simulate = useCallback(async (factory: () => Promise<AssembledMutation>) => {
    const toastId = toastSimulating();
    dispatch({ type: "simulate" });
    simulatedForRef.current = fingerprint;
    try {
      const assembled = await factory();
      assembledRef.current = assembled;
      dispatch({ type: "simulation_ok", simulation: assembled.result });
      toastSimulationReady(toastId);
    } catch (error) {
      assembledRef.current = null;
      const message = error instanceof Error ? error.message : String(error);
      dispatch({ type: "simulation_fail", error: message });
      toastSimulationFailed(message, toastId);
    }
  }, [fingerprint]);

  const confirm = useCallback(async () => {
    if (hasTxHash(state)) {
      dispatch({ type: "submit", hash: "ignored" });
      toastDuplicateSubmit();
      return null;
    }
    const assembled = assembledRef.current;
    if (!assembled) {
      const message = "Simulate immediately before requesting a wallet signature.";
      dispatch({ type: "failed", error: message });
      toastFailed(message);
      return null;
    }
    if (simulatedForRef.current !== fingerprint) {
      assembledRef.current = null;
      dispatch({ type: "failed", error: NETWORK_CHANGED_ERROR });
      toastFailed(NETWORK_CHANGED_ERROR);
      return null;
    }
    const toastId = toastConfirming();
    dispatch({ type: "confirm" });
    const settle = beginTx();
    try {
      const { hash, result } = await submitAssembled(assembled);
      dispatch({ type: "submit_ok", hash });
      toastSubmitted(hash, toastId);
      dispatch({ type: "confirmed" });
      toastConfirmed(hash);
      await onRefresh();
      dispatch({ type: "refresh_done" });
      return { hash, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      dispatch({ type: "failed", error: message });
      toastFailed(message, toastId);
      return null;
    } finally {
      settle();
    }
  }, [beginTx, fingerprint, onRefresh, state]);

  const reset = useCallback(() => {
    assembledRef.current = null;
    dispatch({ type: "reset" });
  }, []);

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
    peekSimulation: () => assembledRef.current?.result,
  };
}

export { DUPLICATE_SUBMIT_ERROR };
