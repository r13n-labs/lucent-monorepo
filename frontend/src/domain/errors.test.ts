import { describe, expect, it } from "vitest";

import { decodeProtocolError } from "./errors.ts";

describe("decodeProtocolError", () => {
  it("maps SortedTroves insert Error(Contract, #9) to InvalidOrderingHint", () => {
    const raw =
      'Transaction simulation failed: "HostError: Error(Contract, #9)"\n' +
      'contract call failed", insert, [CCM6, 19, 5000000000000, {next_id: Void, previous_id: 1}]';
    const decoded = decodeProtocolError(raw);
    expect(decoded.title).toBe("InvalidOrderingHint");
    expect(decoded.guidance).toMatch(/fresh neighbor/i);
    expect(decoded.detail).toBe(raw);
  });
});
