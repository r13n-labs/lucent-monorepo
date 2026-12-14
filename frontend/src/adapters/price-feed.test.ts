import { afterEach, describe, expect, it, vi } from "vitest";

import type { SanitizedDeployment } from "@/config/types.ts";

const viewMethod = vi.fn();

vi.mock("./clients.ts", () => ({ viewMethod }));

const config = { contracts: { price_feed: "ADAPTER" } } as SanitizedDeployment;
const XLM = { tag: "Other", values: ["XLM"] };

function respond(decimals: number, latest: unknown) {
  viewMethod.mockImplementation(async (_config: unknown, id: string, method: string, args?: unknown) => {
    if (id === "ADAPTER" && method === "primary") {
      return { value: { oracle: "REFLECTOR", query_asset: XLM, decimals } };
    }
    if (id === "ADAPTER" && method === "source_max_age") return { value: 720n };
    if (id === "REFLECTOR" && method === "lastprice") {
      expect(args).toEqual({ asset: XLM });
      return latest;
    }
    throw new Error(`unexpected ${id}.${method}`);
  });
}

describe("fetchPriceFeedQuote", () => {
  afterEach(() => {
    viewMethod.mockReset();
  });

  it("reads the adapter's primary source and returns its latest price", async () => {
    respond(14, { price: 19_400_519_914_877n, timestamp: 1_791_540_300n });
    const { fetchPriceFeedQuote } = await import("./price-feed.ts");

    await expect(fetchPriceFeedQuote(config)).resolves.toEqual({
      price: 19_400_519_914_877n,
      timestamp: 1_791_540_300,
      maxAge: 720,
    });
  });

  it("converts source decimals to the branch's 1e14 price scale", async () => {
    respond(7, { price: 1_940_052n, timestamp: 1_791_540_300n });
    const { fetchPriceFeedQuote } = await import("./price-feed.ts");

    await expect(fetchPriceFeedQuote(config)).resolves.toMatchObject({ price: 19_400_520_000_000n });
  });

  it("returns null when the source has no price", async () => {
    respond(14, null);
    const { fetchPriceFeedQuote } = await import("./price-feed.ts");

    await expect(fetchPriceFeedQuote(config)).resolves.toBeNull();
  });
});


it("reads the combined contract quote when primary is unavailable", async () => {
  viewMethod.mockImplementation(async (_config: unknown, id: string, method: string) => {
    expect(id).toBe("ADAPTER");
    if (method === "primary") return { oracle: "REFLECTOR", max_age: 720n };
    if (method === "max_age") return 45000n;
    if (method === "quote_prices") return {
      price: { price: 17_000_000_000_000n, updated_at: 1793511000n },
      redemption_price: { price: 17_000_000_000_000n, updated_at: 1793511000n },
      mode: { tag: "SecondaryOnly" },
    };
    throw new Error(`unexpected ${method}`);
  });
  const { fetchPriceFeedQuote } = await import("./price-feed.ts");
  await expect(fetchPriceFeedQuote(config)).resolves.toMatchObject({
    price: 17_000_000_000_000n, redemptionPrice: 17_000_000_000_000n, mode: "SecondaryOnly", maxAge: 45000,
  });
});
