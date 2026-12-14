import { describe, expect, it } from "vitest";
import {
  explorerContractUrl,
  explorerTxUrl,
  formatBps,
  formatPrice,
  formatRatio,
  formatScaled,
  formatSeconds,
  formatToken,
  shortHash,
} from "./format.ts";

describe("fixed-point formatting", () => {
  it("formats 1e14 ratios as percentages", () => {
    expect(formatRatio("464501809081861")).toBe("464.50%");
    expect(formatRatio("150000000000000")).toBe("150.00%");
    expect(formatRatio("100000000000000")).toBe("100.00%");
  });

  it("formats 7-decimal token amounts without losing precision on huge values", () => {
    expect(formatToken("1380009629")).toBe("138.0009629 starUSD");
    expect(formatToken("10000000000000")).toBe("1,000,000.00 starUSD");
    // Far beyond Number.MAX_SAFE_INTEGER; a float round-trip would corrupt the digits.
    expect(formatToken("123456789012345678901234567")).toBe("12,345,678,901,234,567,890.1234567 starUSD");
    expect(formatToken("0")).toBe("0.00 starUSD");
    expect(formatToken("1")).toBe("0.0000001 starUSD");
  });

  it("formats big 1e14 values exactly", () => {
    expect(formatScaled("12345678901234567890123456789", 14, 4)).toBe("123,456,789,012,345.6789");
    expect(formatRatio("123456789012345678901234567890")).toBe("123,456,789,012,345,678.90%");
  });

  it("rounds half away from zero and handles negatives", () => {
    expect(formatScaled("1005", 3, 2)).toBe("1.01");
    expect(formatScaled("-1005", 3, 2)).toBe("-1.01");
    expect(formatScaled("-4", 3, 2)).toBe("0");
    expect(formatScaled("999999", 6, 2)).toBe("1");
  });

  it("formats prices and basis points", () => {
    expect(formatPrice("12868285382973")).toBe("$0.128683");
    expect(formatPrice("100000000000000")).toBe("$1.00");
    expect(formatBps("1000")).toBe("10%");
    expect(formatBps("1")).toBe("0.01%");
    expect(formatBps(9000)).toBe("90%");
    expect(formatBps("0")).toBe("0%");
  });

  it("returns null for non-integers instead of guessing", () => {
    expect(formatRatio(null)).toBeNull();
    expect(formatRatio("1.5")).toBeNull();
    expect(formatRatio("abc")).toBeNull();
    expect(formatToken(undefined)).toBeNull();
    expect(formatScaled(1.5, 2, 2)).toBeNull();
  });

  it("formats ages", () => {
    expect(formatSeconds("45")).toBe("45 s");
    expect(formatSeconds(315)).toBe("5 min");
    expect(formatSeconds("720")).toBe("12 min");
    expect(formatSeconds(7500)).toBe("2 h 5 min");
  });
});

describe("explorer links", () => {
  const hash = "a".repeat(64);
  it("links only strict 64-char lowercase hex hashes", () => {
    expect(explorerTxUrl("testnet", hash)).toBe(`https://stellar.expert/explorer/testnet/tx/${hash}`);
    expect(explorerTxUrl("mainnet", hash)).toBe(`https://stellar.expert/explorer/public/tx/${hash}`);
    expect(explorerTxUrl("testnet", hash.toUpperCase())).toBeNull();
    expect(explorerTxUrl("testnet", `${hash}/../x`)).toBeNull();
    expect(explorerTxUrl("testnet", `javascript:alert(1)//${"a".repeat(40)}`)).toBeNull();
    expect(explorerTxUrl("testnet", "a".repeat(63))).toBeNull();
    expect(explorerTxUrl(null, hash)).toBeNull();
    expect(explorerTxUrl("testnet", 12)).toBeNull();
  });
  it("shortens hashes", () => {
    expect(shortHash("0123456789abcdef".repeat(4))).toBe("01234567…89abcdef");
  });
});

describe("explorerContractUrl", () => {
  const id = `C${"A".repeat(55)}`;
  it("links only well-formed contract IDs on a known network", () => {
    expect(explorerContractUrl("mainnet", id)).toBe(`https://stellar.expert/explorer/public/contract/${id}`);
    expect(explorerContractUrl("testnet", id)).toBe(`https://stellar.expert/explorer/testnet/contract/${id}`);
    expect(explorerContractUrl(null, id)).toBeNull();
    expect(explorerContractUrl("mainnet", `${id}x`)).toBeNull();
    expect(explorerContractUrl("mainnet", `G${"A".repeat(55)}`)).toBeNull();
    expect(explorerContractUrl("mainnet", "C" + "1".repeat(55))).toBeNull();
    expect(explorerContractUrl("mainnet", 5)).toBeNull();
  });
});
