import { describe, expect, it } from "vitest";

import {
  assertCycleTransition,
  evaluateCycleEconomics,
  feeStroopsToSettlement,
} from "../src/redemption/domain/cycle.js";
import type { SwapQuote } from "../src/redemption/ports/swap-executor.js";

function quote(input: Partial<SwapQuote> & Pick<SwapQuote, "leg">): SwapQuote {
  return {
    leg: input.leg,
    kind: input.kind ?? "direct",
    inputToken: input.inputToken ?? "settlement",
    outputToken: input.outputToken ?? "starUSD",
    amountIn: input.amountIn ?? 10_200_000n,
    quotedAmountOut: input.quotedAmountOut ?? 10_100_000n,
    minimumAmountOut: input.minimumAmountOut ?? 10_000_000n,
    route: input.route ?? [
      {
        poolId: "pool",
        poolHash: "00".repeat(32),
        tokenIn: input.inputToken ?? "settlement",
        tokenOut: input.outputToken ?? "starUSD",
      },
    ],
    swapChainXdr: input.swapChainXdr ?? null,
    quotedAt: input.quotedAt ?? new Date().toISOString(),
  };
}

describe("redemption cycle economics", () => {
  it("converts the three transaction fee caps conservatively and accepts positive economics", () => {
    const buy = quote({ leg: "buy-star-usd" });
    const sell = quote({
      leg: "sell-collateral",
      kind: "chained",
      inputToken: "xlm",
      outputToken: "settlement",
      amountIn: 50_000_000n,
      quotedAmountOut: 20_000_000n,
      minimumAmountOut: 19_000_000n,
      swapChainXdr: "AAAA",
    });
    const decision = evaluateCycleEconomics({
      settlementInput: buy.amountIn,
      redemptionAmount: 10_000_000n,
      buyQuote: buy,
      sellQuote: sell,
      maximumFeePerTransactionStroops: 10_000n,
      minimumProfitBaseUnits: 1_000_000n,
    });

    expect(decision.ready).toBe(true);
    expect(decision.plan.maximumFeeReserveSettlement).toBe(11_400n);
    expect(decision.plan.worstCaseProfit).toBe(8_788_600n);
  });

  it("rejects an underfunded buy and a cycle below the end-to-end profit floor", () => {
    const buy = quote({ leg: "buy-star-usd", minimumAmountOut: 9_999_999n });
    const sell = quote({
      leg: "sell-collateral",
      kind: "chained",
      inputToken: "xlm",
      outputToken: "settlement",
      amountIn: 50_000_000n,
      minimumAmountOut: 10_100_000n,
      quotedAmountOut: 10_200_000n,
      swapChainXdr: "AAAA",
    });
    const decision = evaluateCycleEconomics({
      settlementInput: buy.amountIn,
      redemptionAmount: 10_000_000n,
      buyQuote: buy,
      sellQuote: sell,
      maximumFeePerTransactionStroops: 100n,
      minimumProfitBaseUnits: 0n,
    });

    expect(decision.ready).toBe(false);
    expect(decision.blockers).toEqual([
      "buy quote minimum output does not fund the requested redemption",
      expect.stringMatching(/worst-case cycle profit/),
    ]);
  });

  it("rounds fee conversion up and prevents skipping inventory-exposure states", () => {
    expect(feeStroopsToSettlement(3n, 2n, 1n)).toBe(2n);
    expect(() => assertCycleTransition("Buying", "Redeeming")).toThrow(/invalid/);
    expect(() => assertCycleTransition("Confirmed", "Selling")).toThrow(/invalid/);
  });

  it("fails closed on mismatched leg kinds and quote amount bounds", () => {
    const buy = quote({
      leg: "buy-star-usd",
      kind: "chained",
      minimumAmountOut: 10_200_001n,
      quotedAmountOut: 10_200_000n,
    });
    const sell = quote({
      leg: "sell-collateral",
      kind: "direct",
      inputToken: "xlm",
      outputToken: "settlement",
      amountIn: 50_000_000n,
      quotedAmountOut: 20_000_000n,
      minimumAmountOut: 19_000_000n,
    });
    const decision = evaluateCycleEconomics({
      settlementInput: 10_200_000n,
      redemptionAmount: 10_000_000n,
      buyQuote: buy,
      sellQuote: sell,
      maximumFeePerTransactionStroops: 10_000n,
      minimumProfitBaseUnits: 0n,
    });

    expect(decision.ready).toBe(false);
    expect(decision.blockers).toEqual(
      expect.arrayContaining([
        "cycle quote legs or swap kinds are invalid",
        "cycle quotes contain invalid amount bounds",
      ]),
    );
  });
});
