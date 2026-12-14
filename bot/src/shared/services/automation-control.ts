export type ApprovalControl = {
  paused: boolean;
  approvalPending: boolean;
  approvalExpiresAt: string | null;
};

export function approvalExpired(control: ApprovalControl, nowMs: number): boolean {
  if (!control.approvalPending) return false;
  const expiresAt = control.approvalExpiresAt ? Date.parse(control.approvalExpiresAt) : NaN;
  return !Number.isFinite(expiresAt) || expiresAt <= nowMs;
}

// Storage owns atomic approval consumption and scope checks. Feature workers
// retain eligibility checks, cooldowns and the signing boundary.
export class ScopedAutomationControl<Control extends ApprovalControl> {
  constructor(
    private readonly store: {
      setPaused(paused: boolean, scope: string): Control;
      grantOneShotApproval(ttlMs: number, scope: string): Control;
    },
    private readonly scope: string,
    private readonly record: (paused: boolean, pending: boolean) => void,
  ) {}

  setPaused(paused: boolean): Control {
    return this.#record(this.store.setPaused(paused, this.scope));
  }
  grant(ttlMs: number): Control {
    return this.#record(this.store.grantOneShotApproval(ttlMs, this.scope));
  }
  #record(control: Control): Control {
    this.record(control.paused, control.approvalPending);
    return control;
  }
}
