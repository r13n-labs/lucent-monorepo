import { describe, expect, it } from "vitest";

import {
  candidateAmounts,
  findFundingQuote,
  meetsProfitMargin,
  rateDeteriorationExceeded,
} from "../src/redemption/domain/sizing.js";
import type { SwapQuote } from "../src/redemption/ports/swap-executor.js";
function quote(input: bigint, output: bigint): SwapQuote {
  return {
    leg: "buy-star-usd",
    kind: "direct",
    inputToken: "USDC",
    outputToken: "starUSD",
    amountIn: input,
    quotedAmountOut: output,
    minimumAmountOut: output,
    route: [],
    swapChainXdr: null,
    quotedAt: new Date().toISOString(),
  };
}
describe("bounded sizing arithmetic", () => {
  it("keeps endpoints without duplicating small integer candidates", () => {
    expect(candidateAmounts(1n, 3n, 16)).toEqual([1n, 2n, 3n]);
    expect(candidateAmounts(9n, 9n, 2)).toEqual([9n]);
  });
  it("does not round a sub-threshold profit into eligibility", () => {
    expect(meetsProfitMargin(1n, 10001n, 1n)).toBe(false);
    expect(meetsProfitMargin(1n, 10000n, 1n)).toBe(true);
    expect(meetsProfitMargin(0n, 1n, 0n)).toBe(false);
    expect(meetsProfitMargin(-1n, 1n, 1n)).toBe(false);
  });
  it("funds from quotes below or above parity without overspending its cap", async () => {
    const cheap = await findFundingQuote(10000n, 11000n, 6, async (input) =>
      quote(input, input * 2n),
    );
    expect(cheap.amountIn).toBe(5000n);
    const dear = await findFundingQuote(10000n, 21000n, 6, async (input) =>
      quote(input, input / 2n),
    );
    expect(dear.amountIn).toBe(20000n);
    await expect(
      findFundingQuote(10000n, 15000n, 6, async (input) => quote(input, input / 2n)),
    ).rejects.toThrow(/capital cap/);
  });
  it("compares effective exchange rates using integer cross products", () => {
    expect(rateDeteriorationExceeded(quote(1000n, 989n), quote(10n, 10n), 100n)).toBe(true);
    expect(rateDeteriorationExceeded(quote(1000n, 990n), quote(10n, 10n), 100n)).toBe(false);
  });
});
