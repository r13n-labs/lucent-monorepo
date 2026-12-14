import { describe, expect, it } from "vitest";
import {
  actionForMutationEvent,
  mayResubmit,
  type MutationEvent,
} from "./mutation-policy.js";

describe("mutation submit-once policy", () => {
  it("does not submit after a simulation error", () => {
    const action = actionForMutationEvent({
      type: "simulation_error",
      error: "host error",
    });
    expect(action).toEqual({
      type: "do_not_submit",
      reason: "simulation failed: host error",
    });
    expect(mayResubmit(action)).toBe(false);
  });

  it("does not submit a restore-required simulation", () => {
    const action = actionForMutationEvent({ type: "simulation_restore" });
    expect(action.type).toBe("do_not_submit");
    expect(mayResubmit(action)).toBe(false);
  });

  it("submits at most once after a successful simulation", () => {
    const action = actionForMutationEvent({ type: "simulation_success" });
    expect(action).toEqual({ type: "submit_once" });
    expect(mayResubmit(action)).toBe(false);
  });

  it("polls the returned hash and never resubmits", () => {
    const hash = "abc123";
    const events: MutationEvent[] = [
      { type: "hash_returned", hash },
      { type: "pending", hash },
      { type: "success", hash },
    ];
    for (const event of events) {
      const action = actionForMutationEvent(event);
      expect(action).toEqual({ type: "poll", hash });
      expect(mayResubmit(action)).toBe(false);
    }
  });

  it("does not retry on-chain failure", () => {
    const action = actionForMutationEvent({
      type: "failed_on_chain",
      hash: "deadbeef",
      detail: "contract error #17",
    });
    expect(action).toEqual({
      type: "return_failure",
      retry: false,
      detail: "contract error #17",
    });
    expect(mayResubmit(action)).toBe(false);
  });

  it("does not retry an ambiguous RPC outcome", () => {
    const action = actionForMutationEvent({
      type: "ambiguous",
      hash: "fff",
      detail: "timeout waiting for getTransaction",
    });
    expect(action.type).toBe("resolve_without_retry");
    expect(mayResubmit(action)).toBe(false);
  });
});
