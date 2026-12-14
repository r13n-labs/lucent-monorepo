import { Address, Keypair, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import type { AquariusCycleConfig } from "../src/redemption/config/schema.js";
import type { SwapQuote } from "../src/redemption/ports/swap-executor.js";
import { SwapPreparationError } from "../src/redemption/ports/swap-executor.js";
import {
  assertAquariusQuoteShape,
  buildAquariusSwapOperation,
  parseAquariusAmount,
  parseAquariusSwapChain,
} from "../src/redemption/stellar/aquarius-swap-executor.js";

function contract(fill: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, fill));
}

function functionCall(invocation: xdr.SorobanAuthorizedInvocation) {
  return invocation.function().contractFn();
}

function chainXdr(input: string, output: string, hash: Buffer): string {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvVec([
      xdr.ScVal.scvVec([Address.fromString(input).toScVal(), Address.fromString(output).toScVal()]),
      xdr.ScVal.scvBytes(hash),
      Address.fromString(output).toScVal(),
    ]),
  ]).toXDR("base64");
}

function aquariusConfig(settlement: string, buyPool: string): AquariusCycleConfig {
  return {
    apiUrl: "https://example.test/api",
    routerId: contract(20),
    routerWasmSha256: "01".repeat(32),
    settlementAssetCode: "USDC",
    settlementAssetIssuer: Keypair.random().publicKey(),
    settlementAssetSac: settlement,
    buyPoolId: buyPool,
    buyPoolHash: "09".repeat(32),
    poolWasmSha256Allowlist: ["02".repeat(32)],
    sellPoolAllowlist: [contract(21)],
    buyBufferBps: 100n,
    buySlippageBps: 100n,
    sellSlippageBps: 100n,
    minimumProfitBaseUnits: 0n,
    minimumSettlementReserveBaseUnits: 0n,
    maximumRouteHops: 4,
    quoteTtlMs: 30_000,
  };
}

describe("Aquarius swap safety boundary", () => {
  it("accepts safe JSON integers but rejects precision-unsafe quote amounts", () => {
    expect(parseAquariusAmount(26_011_181)).toBe(26_011_181n);
    expect(parseAquariusAmount("26011181")).toBe(26_011_181n);
    expect(() => parseAquariusAmount(Number.MAX_SAFE_INTEGER + 1)).toThrow(/precision-safe/);
    expect(() => parseAquariusAmount(1.5)).toThrow(/precision-safe/);
  });

  it("rejects a routed API payload that is not token-contiguous", () => {
    const input = contract(1);
    const output = contract(2);
    const unrelated = contract(3);
    const xdrValue = chainXdr(unrelated, output, Buffer.alloc(32, 9));

    expect(() => parseAquariusSwapChain(xdrValue, [contract(4)], input, output)).toThrow(
      /not token-contiguous/,
    );
  });

  it("decodes pool hashes and endpoints from a bounded chained route", () => {
    const input = contract(1);
    const output = contract(2);
    const pool = contract(4);
    const hash = Buffer.alloc(32, 9);
    const route = parseAquariusSwapChain(chainXdr(input, output, hash), [pool], input, output);

    expect(route).toEqual([
      {
        poolId: pool,
        poolHash: hash.toString("hex"),
        tokenIn: input,
        tokenOut: output,
      },
    ]);
  });

  it("normalizes malformed typed XDR into a fail-closed quote error", () => {
    try {
      parseAquariusSwapChain(
        xdr.ScVal.scvU32(1).toXDR("base64"),
        [contract(4)],
        contract(1),
        contract(2),
      );
      throw new Error("malformed swap chain was accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(SwapPreparationError);
      expect((error as SwapPreparationError).classification).toBe("quote_invalid");
    }
  });

  it("binds a persisted routed quote to its exact swap-chain contents", () => {
    const native = contract(1);
    const starUsd = contract(2);
    const settlement = contract(3);
    const pool = contract(4);
    const hash = Buffer.alloc(32, 9);
    const quote: SwapQuote = {
      leg: "sell-collateral",
      kind: "chained",
      inputToken: native,
      outputToken: settlement,
      amountIn: 50_000n,
      quotedAmountOut: 20_000n,
      minimumAmountOut: 19_000n,
      route: [
        {
          poolId: pool,
          poolHash: "08".repeat(32),
          tokenIn: native,
          tokenOut: settlement,
        },
      ],
      swapChainXdr: chainXdr(native, settlement, hash),
      quotedAt: new Date().toISOString(),
    };
    const deployment = {
      nativeXlmSac: native,
      starUsd: { sac: starUsd },
    } as unknown as Parameters<typeof assertAquariusQuoteShape>[1];

    expect(() =>
      assertAquariusQuoteShape(quote, deployment, aquariusConfig(settlement, contract(5))),
    ).toThrow(/does not match its swap-chain XDR/);
  });

  it("rejects future-dated and stale quotes before any compatibility reads", () => {
    const native = contract(1);
    const starUsd = contract(2);
    const settlement = contract(3);
    const buyPool = contract(4);
    const now = Date.parse("2026-09-07T12:00:00.000Z");
    const quote: SwapQuote = {
      leg: "buy-star-usd",
      kind: "direct",
      inputToken: settlement,
      outputToken: starUsd,
      amountIn: 10_000n,
      quotedAmountOut: 10_000n,
      minimumAmountOut: 9_900n,
      route: [
        {
          poolId: buyPool,
          poolHash: "09".repeat(32),
          tokenIn: settlement,
          tokenOut: starUsd,
        },
      ],
      swapChainXdr: null,
      quotedAt: new Date(now + 5_001).toISOString(),
    };
    const deployment = {
      nativeXlmSac: native,
      starUsd: { sac: starUsd },
    } as unknown as Parameters<typeof assertAquariusQuoteShape>[1];
    const config = aquariusConfig(settlement, buyPool);

    expect(() => assertAquariusQuoteShape(quote, deployment, config, now)).toThrow(/future/);
    expect(() =>
      assertAquariusQuoteShape(
        { ...quote, quotedAt: new Date(now - config.quoteTtlMs - 1).toISOString() },
        deployment,
        config,
        now,
      ),
    ).toThrow(/expired/);
  });

  it("builds a direct swap authorization limited to router -> pool -> exact token transfer", () => {
    const router = contract(1);
    const pool = contract(2);
    const input = contract(3);
    const output = contract(4);
    const user = Keypair.random().publicKey();
    const quote: SwapQuote = {
      leg: "buy-star-usd",
      kind: "direct",
      inputToken: input,
      outputToken: output,
      amountIn: 12_345n,
      quotedAmountOut: 11_500n,
      minimumAmountOut: 11_000n,
      route: [
        {
          poolId: pool,
          poolHash: "09".repeat(32),
          tokenIn: input,
          tokenOut: output,
        },
      ],
      swapChainXdr: null,
      quotedAt: new Date().toISOString(),
    };
    const built = buildAquariusSwapOperation(router, user, quote);
    expect(built.auth).toHaveLength(1);
    expect(built.auth[0]?.credentials().switch().name).toBe("sorobanCredentialsSourceAccount");
    const root = built.auth[0]?.rootInvocation();
    expect(root).toBeDefined();
    if (!root) throw new Error("missing root authorization");
    expect(Address.fromScAddress(functionCall(root).contractAddress()).toString()).toBe(router);
    expect(functionCall(root).functionName().toString()).toBe("swap");
    expect(root.subInvocations()).toHaveLength(1);
    const poolCall = root.subInvocations()[0];
    if (!poolCall) throw new Error("missing pool authorization");
    expect(Address.fromScAddress(functionCall(poolCall).contractAddress()).toString()).toBe(pool);
    expect(poolCall.subInvocations()).toHaveLength(1);
    const transfer = poolCall.subInvocations()[0];
    if (!transfer) throw new Error("missing transfer authorization");
    expect(Address.fromScAddress(functionCall(transfer).contractAddress()).toString()).toBe(input);
    expect(functionCall(transfer).functionName().toString()).toBe("transfer");
    expect(
      functionCall(transfer)
        .args()
        .map((arg) => scValToNative(arg)),
    ).toEqual([user, pool, 12_345n]);
    expect(transfer.subInvocations()).toHaveLength(0);
  });

  it("builds a chained swap authorization with one exact transfer to the router", () => {
    const router = contract(1);
    const pool = contract(2);
    const input = contract(3);
    const output = contract(4);
    const user = Keypair.random().publicKey();
    const quote: SwapQuote = {
      leg: "sell-collateral",
      kind: "chained",
      inputToken: input,
      outputToken: output,
      amountIn: 50_000n,
      quotedAmountOut: 20_000n,
      minimumAmountOut: 19_000n,
      route: [
        {
          poolId: pool,
          poolHash: "09".repeat(32),
          tokenIn: input,
          tokenOut: output,
        },
      ],
      swapChainXdr: chainXdr(input, output, Buffer.alloc(32, 9)),
      quotedAt: new Date().toISOString(),
    };
    const built = buildAquariusSwapOperation(router, user, quote);
    const root = built.auth[0]?.rootInvocation();
    if (!root) throw new Error("missing root authorization");
    expect(functionCall(root).functionName().toString()).toBe("swap_chained");
    expect(root.subInvocations()).toHaveLength(1);
    const transfer = root.subInvocations()[0];
    if (!transfer) throw new Error("missing transfer authorization");
    expect(
      functionCall(transfer)
        .args()
        .map((arg) => scValToNative(arg)),
    ).toEqual([user, router, 50_000n]);
  });
});
