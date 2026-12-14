/**
 * Submit-once policy for non-idempotent Soroban mutations.
 *
 * A transaction hash is a point of no return: poll that hash, never rebuild
 * and resubmit the same economic command.
 */

export type MutationEvent =
  | { type: "simulation_error"; error: string }
  | { type: "simulation_restore" }
  | { type: "simulation_success" }
  | { type: "send_rejected"; detail: string }
  | { type: "hash_returned"; hash: string }
  | { type: "pending"; hash: string }
  | { type: "success"; hash: string }
  | { type: "failed_on_chain"; hash: string; detail: string }
  | { type: "ambiguous"; hash?: string; detail: string };

export type MutationAction =
  | { type: "do_not_submit"; reason: string }
  | { type: "submit_once" }
  | { type: "poll"; hash: string }
  | { type: "return_failure"; retry: false; detail: string }
  | { type: "resolve_without_retry"; reason: string };

export function actionForMutationEvent(event: MutationEvent): MutationAction {
  switch (event.type) {
    case "simulation_error":
      return {
        type: "do_not_submit",
        reason: `simulation failed: ${event.error}`,
      };
    case "simulation_restore":
      return {
        type: "do_not_submit",
        reason: "simulation requires restore; not submitted",
      };
    case "simulation_success":
      return { type: "submit_once" };
    case "send_rejected":
      return {
        type: "return_failure",
        retry: false,
        detail: event.detail,
      };
    case "hash_returned":
    case "pending":
      return { type: "poll", hash: event.hash };
    case "success":
      return { type: "poll", hash: event.hash };
    case "failed_on_chain":
      return {
        type: "return_failure",
        retry: false,
        detail: event.detail,
      };
    case "ambiguous":
      return {
        type: "resolve_without_retry",
        reason: event.hash
          ? `ambiguous after hash ${event.hash}: ${event.detail}`
          : event.detail,
      };
    default: {
      const _exhaustive: never = event;
      return {
        type: "resolve_without_retry",
        reason: `unhandled mutation event: ${JSON.stringify(_exhaustive)}`,
      };
    }
  }
}

export function mayResubmit(action: MutationAction): boolean {
  return false;
}

export type MutationResult<T = unknown> = {
  hash?: string;
  ledger?: number;
  status: "success" | "simulation_error" | "send_error" | "failed" | "ambiguous";
  returnValue: T | null;
  contractError?: string;
  diagnostics?: string;
  authAddresses: string[];
  sendCount: number;
};
