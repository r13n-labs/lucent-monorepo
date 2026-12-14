export type TxPhase =
  | "edit"
  | "preview"
  | "simulating"
  | "review"
  | "confirm_in_wallet"
  | "submitted"
  | "confirmed"
  | "failed"
  | "refresh";

export type TxState = {
  phase: TxPhase;
  hash?: string;
  error?: string;
  simulation?: unknown;
};

export type TxEvent =
  | { type: "preview" }
  | { type: "simulate" }
  | { type: "simulation_ok"; simulation: unknown }
  | { type: "simulation_fail"; error: string }
  | { type: "confirm" }
  | { type: "wallet_signed" }
  | { type: "submit"; hash?: string }
  | { type: "submit_ok"; hash: string }
  | { type: "submit_fail"; error: string }
  | { type: "confirmed" }
  | { type: "failed"; error: string }
  | { type: "refresh_done" }
  | { type: "reset" }
  | { type: "edit" };

export const DUPLICATE_SUBMIT_ERROR =
  "Duplicate submit rejected: a transaction hash already exists. Poll the existing hash instead of resubmitting.";

export function initialTxState(): TxState {
  return { phase: "edit" };
}

function rejectDuplicate(state: TxState): TxState {
  return { ...state, error: DUPLICATE_SUBMIT_ERROR };
}

export function hasTxHash(state: TxState): boolean {
  return typeof state.hash === "string" && state.hash.length > 0;
}

export function reduceTx(state: TxState, event: TxEvent): TxState {
  if (event.type === "reset" || event.type === "edit") {
    return initialTxState();
  }

  const isSubmitAttempt =
    event.type === "submit" ||
    event.type === "submit_ok" ||
    event.type === "confirm" ||
    event.type === "wallet_signed";
  if (isSubmitAttempt && hasTxHash(state)) {
    return rejectDuplicate(state);
  }

  switch (event.type) {
    case "preview":
      return { phase: "preview", simulation: state.simulation };
    case "simulate":
      return { phase: "simulating", simulation: state.simulation };
    case "simulation_ok":
      return { phase: "review", simulation: event.simulation };
    case "simulation_fail":
      return { phase: "failed", error: event.error, simulation: state.simulation };
    case "confirm":
      return { phase: "confirm_in_wallet", simulation: state.simulation };
    case "wallet_signed":
      return { phase: "confirm_in_wallet", simulation: state.simulation };
    case "submit":
      if (event.hash) {
        return { phase: "submitted", hash: event.hash, simulation: state.simulation };
      }
      return { phase: "confirm_in_wallet", simulation: state.simulation };
    case "submit_ok":
      return { phase: "submitted", hash: event.hash, simulation: state.simulation };
    case "submit_fail":
      return { phase: "failed", error: event.error, simulation: state.simulation };
    case "confirmed":
      return { phase: "confirmed", hash: state.hash, simulation: state.simulation };
    case "failed":
      return { phase: "failed", hash: state.hash, error: event.error, simulation: state.simulation };
    case "refresh_done":
      return { phase: "refresh", hash: state.hash, simulation: state.simulation };
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}
