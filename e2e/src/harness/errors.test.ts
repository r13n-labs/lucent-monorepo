import { describe, expect, it } from "vitest";
import {
  ERR_INVALID_MAXIMUM_FEE,
  ERR_INVALID_REDEMPTION_AMOUNT,
} from "../errors.js";

describe("registry redemption error matchers", () => {
  it("zero-amount redeem matches InvalidRedemptionAmount #31, not InvalidMaximumFee #32", () => {
    const zeroAmount = "Error(Contract, #31) InvalidRedemptionAmount";
    expect(ERR_INVALID_REDEMPTION_AMOUNT.test(zeroAmount)).toBe(true);
    expect(ERR_INVALID_MAXIMUM_FEE.test(zeroAmount)).toBe(false);
    expect(ERR_INVALID_MAXIMUM_FEE.test("Error(Contract, #32)")).toBe(true);
  });
});
