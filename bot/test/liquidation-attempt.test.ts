import { describe, expect, it } from "vitest";

import { assertAttemptTransition } from "../src/liquidation/domain/liquidation-attempt.js";

describe("liquidation attempt state machine", () => {
  it("permits the submit-once happy path", () => {
    expect(() => assertAttemptTransition("Signed", "SendStarted")).not.toThrow();
    expect(() => assertAttemptTransition("SendStarted", "Submitted")).not.toThrow();
    expect(() => assertAttemptTransition("Submitted", "Confirmed")).not.toThrow();
  });

  it("forbids resubmission and terminal-state transitions", () => {
    expect(() => assertAttemptTransition("SendStarted", "Signed")).toThrow(/invalid/);
    expect(() => assertAttemptTransition("Confirmed", "Queued")).toThrow(/invalid/);
  });
});
