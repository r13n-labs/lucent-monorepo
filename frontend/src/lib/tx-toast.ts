import { getLocalSigner } from "@/adapters/active-signer.ts";
import { toastManager } from "@/components/ui/toast-manager.ts";
import { decodeProtocolError } from "@/domain/errors.ts";

function signingLabel(): string {
  return getLocalSigner()?.kind === "agent" ? "Signing with agent" : "Confirm in wallet";
}

export function toastSimulating(): string {
  return toastManager.add({
    type: "loading",
    title: "Simulating",
    description: "Building and simulating the transaction…",
    timeout: 0,
  });
}

export function dismissSimulation(id: string): void {
  toastManager.close(id);
}

export function toastSimulationReady(id?: string): void {
  const payload = {
    type: "success",
    title: "Simulation ready",
    description: "Review the result, then confirm to sign.",
    timeout: 5000,
  } as const;
  if (id) {
    toastManager.update(id, payload);
  } else {
    toastManager.add(payload);
  }
}

export function toastSimulationFailed(error: string, id?: string): void {
  const decoded = decodeProtocolError(error);
  const payload = {
    type: "error",
    title: decoded.title,
    description: decoded.guidance,
    timeout: 10_000,
  } as const;
  if (id) {
    toastManager.update(id, payload);
  } else {
    toastManager.add(payload);
  }
}

export function toastConfirming(): string {
  return toastManager.add({
    type: "loading",
    title: signingLabel(),
    description:
      getLocalSigner()?.kind === "agent"
        ? "The local agent is signing this transaction…"
        : "Approve the transaction in your wallet…",
    timeout: 0,
  });
}

export function toastSubmitted(hash: string, id?: string): void {
  const payload = {
    type: "success",
    title: "Submitted",
    description: `Hash ${hash.slice(0, 10)}…`,
    timeout: 6000,
  } as const;
  if (id) {
    toastManager.update(id, payload);
  } else {
    toastManager.add(payload);
  }
}

export function toastConfirmed(hash?: string): void {
  toastManager.add({
    type: "success",
    title: "Confirmed",
    description: hash ? `Transaction ${hash.slice(0, 10)}… confirmed.` : "Transaction confirmed.",
    timeout: 6000,
  });
}

export function toastFailed(error: string, id?: string): void {
  const decoded = decodeProtocolError(error);
  const payload = {
    type: "error",
    title: decoded.title,
    description: decoded.guidance,
    timeout: 10_000,
  } as const;
  if (id) {
    toastManager.update(id, payload);
  } else {
    toastManager.add(payload);
  }
}

export function toastFunding(): string {
  return toastManager.add({
    type: "loading",
    title: "Funding account",
    description: "Asking Friendbot for XLM…",
    timeout: 0,
  });
}

export function toastFunded(id?: string): void {
  const payload = {
    type: "success",
    title: "Account funded",
    description: "Friendbot created this account with starting XLM.",
    timeout: 6000,
  } as const;
  if (id) {
    toastManager.update(id, payload);
  } else {
    toastManager.add(payload);
  }
}

// Friendbot failures are plain HTTP problems, not protocol errors — skip decodeProtocolError.
export function toastFundFailed(message: string, id?: string): void {
  const payload = {
    type: "error",
    title: "Funding failed",
    description: message,
    timeout: 10_000,
  } as const;
  if (id) {
    toastManager.update(id, payload);
  } else {
    toastManager.add(payload);
  }
}

export function toastDuplicateSubmit(): void {
  toastManager.add({
    type: "error",
    title: "Already submitted",
    description: "A transaction hash already exists. Poll that hash instead of resubmitting.",
    timeout: 8000,
  });
}
