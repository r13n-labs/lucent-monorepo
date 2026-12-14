import { describe, expect, it } from "vitest";

import { TOKEN_UNIT } from "./precision.ts";
import { resolveMaximumUpfrontFee, UNCAPPED_UPFRONT_FEE } from "./upfront-fee.ts";

describe("resolveMaximumUpfrontFee", () => {
  it("treats blank as uncapped so the protocol-quoted fee is accepted", () => {
    expect(resolveMaximumUpfrontFee("")).toBe(UNCAPPED_UPFRONT_FEE);
    expect(resolveMaximumUpfrontFee("   ")).toBe(UNCAPPED_UPFRONT_FEE);
  });

  it("parses an explicit starUSD fee cap", () => {
    expect(resolveMaximumUpfrontFee("5")).toBe(5n * TOKEN_UNIT);
  });
});
