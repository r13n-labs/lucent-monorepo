import { describe, expect, it } from "vitest";

import {
  DUPLICATE_SUBMIT_ERROR,
  hasTxHash,
  initialTxState,
  reduceTx,
} from "./tx-machine.ts";

describe("transaction state machine", () => {
  it("walks Edit → Preview → Simulating → Review → Confirm in wallet → Submitted → Confirmed → Refresh", () => {
    let state = initialTxState();
    expect(state.phase).toBe("edit");
    state = reduceTx(state, { type: "preview" });
    expect(state.phase).toBe("preview");
    state = reduceTx(state, { type: "simulate" });
    expect(state.phase).toBe("simulating");
    state = reduceTx(state, { type: "simulation_ok", simulation: { fee: 1n } });
    expect(state.phase).toBe("review");
    state = reduceTx(state, { type: "confirm" });
    expect(state.phase).toBe("confirm_in_wallet");
    state = reduceTx(state, { type: "submit_ok", hash: "abc123" });
    expect(state.phase).toBe("submitted");
    expect(state.hash).toBe("abc123");
    state = reduceTx(state, { type: "confirmed" });
    expect(state.phase).toBe("confirmed");
    state = reduceTx(state, { type: "refresh_done" });
    expect(state.phase).toBe("refresh");
  });

  it("rejects a duplicate submit once a hash exists", () => {
    let state = reduceTx(initialTxState(), { type: "submit_ok", hash: "existing-hash" });
    expect(hasTxHash(state)).toBe(true);
    const duplicate = reduceTx(state, { type: "submit_ok", hash: "second-hash" });
    expect(duplicate.hash).toBe("existing-hash");
    expect(duplicate.error).toBe(DUPLICATE_SUBMIT_ERROR);
    const confirmAgain = reduceTx(state, { type: "confirm" });
    expect(confirmAgain.hash).toBe("existing-hash");
    expect(confirmAgain.error).toBe(DUPLICATE_SUBMIT_ERROR);
    const submitEvent = reduceTx(state, { type: "submit", hash: "third" });
    expect(submitEvent.hash).toBe("existing-hash");
    expect(submitEvent.error).toBe(DUPLICATE_SUBMIT_ERROR);
  });

  it("records simulation failures without inventing a hash", () => {
    const state = reduceTx(initialTxState(), {
      type: "simulation_fail",
      error: "UpfrontFeeTooHigh",
    });
    expect(state.phase).toBe("failed");
    expect(state.hash).toBeUndefined();
  });
});
