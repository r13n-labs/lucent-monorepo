import { describe, expect, it } from "vitest";
import { formatDetails, oracleModeLabel } from "./details.ts";

describe("check details", () => {
  it("formats collateral-ratio details with 1e14 scaling and token units", () => {
    const { primary, rest } = formatDetails({
      key: "risk:xlm:collateral-ratio", category: "risk",
      details: { collateralRatio: "464501809081861", criticalCollateralRatio: "150000000000000", shutdownCollateralRatio: "100000000000000", debt: "1380009629", ledger: 5881354 },
    });
    expect(primary).toEqual([
      { label: "Collateral ratio", value: "464.50%" },
      { label: "Critical below", value: "150.00%" },
      { label: "Shutdown below", value: "100.00%" },
    ]);
    expect(rest).toEqual([
      { label: "Debt", value: "138.0009629 starUSD" },
      { label: "Ledger", value: "5881354" },
    ]);
  });

  it("shows a null ratio (zero debt) as 'No debt' rather than crashing or 0%", () => {
    const { primary } = formatDetails({
      key: "risk:xlm:collateral-ratio", category: "risk",
      details: { collateralRatio: null, criticalCollateralRatio: "150000000000000", shutdownCollateralRatio: "100000000000000", debt: "0" },
    });
    expect(primary[0]).toEqual({ label: "Collateral ratio", value: "No debt" });
    const cov = formatDetails({ key: "risk:xlm:sp-coverage", category: "risk", details: { coverageBps: null, deposits: "0", debt: "0", minimumCoverageBps: 1000 } });
    expect(cov.primary[0]).toEqual({ label: "Coverage", value: "No debt" });
  });

  it("formats bps and ages", () => {
    const { primary } = formatDetails({
      key: "risk:xlm:debt-cap", category: "risk",
      details: { utilizationBps: "1", debt: "1380009629", debtCap: "10000000000000", warningBps: 9000 },
    });
    expect(primary.map((r) => r.value)).toEqual(["0.01%", "138.0009629 starUSD", "1,000,000.00 starUSD"]);
    const oracle = formatDetails({ key: "oracle:xlm", category: "oracle", details: { price: "12868285382973", ageSeconds: "315", maxAgeSeconds: "720" } });
    expect(oracle.primary.map((r) => r.value)).toEqual(["$0.128683", "5 min", "12 min"]);
  });

  it("puts unknown detail keys, raw, in the expandable rest", () => {
    const { primary, rest } = formatDetails({
      key: "indexer", category: "indexer",
      details: { indexedLedger: 5881353, lagLedgers: 1, someNewField: "<b>x</b>", flag: true, empty: null },
    });
    expect(primary[0]).toEqual({ label: "Indexed ledger", value: "5881353" });
    expect(rest).toEqual([
      { label: "someNewField", value: "<b>x</b>" },
      { label: "flag", value: "true" },
      { label: "empty", value: "null" },
    ]);
  });

  it("renders an unknown check with only raw details", () => {
    const { primary, rest } = formatDetails({ key: "future:thing", category: "future", details: { a: "1", b: 2 } });
    expect(primary).toEqual([]);
    expect(rest).toEqual([{ label: "a", value: "1" }, { label: "b", value: "2" }]);
  });

  it("falls back to raw for a known key with a malformed value", () => {
    const { primary } = formatDetails({ key: "risk:xlm:collateral-ratio", category: "risk", details: { collateralRatio: "not-a-number" } });
    expect(primary[0]).toEqual({ label: "collateralRatio", value: "not-a-number" });
  });
});

describe("lag wording", () => {
  it("uses the singular for one ledger", () => {
    expect(formatDetails({ key: "indexer", category: "indexer", details: { lagLedgers: 1 } }).primary[0]?.value).toBe("1 ledger");
    expect(formatDetails({ key: "indexer", category: "indexer", details: { lagLedgers: 2 } }).primary[0]?.value).toBe("2 ledgers");
  });

  describe("mainnet oracle checks", () => {
    const A = "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN";
    it("shows pricing mode in plain language with prices and ages", () => {
      const { primary } = formatDetails({ key: "oracle:xlm", category: "oracle", details: { mode: "DualAgreed", price: "12909361000000", redemptionPrice: "12931112947658", ageSeconds: "501", maxAgeSeconds: "45000", updatedAt: "1795431910", ledger: 1 } });
      expect(primary).toEqual([
        { label: "Pricing mode", value: "Both sources agree" },
        { label: "Price", value: "$0.129094" },
        { label: "Redemption price", value: "$0.129311" },
        { label: "Age", value: "8 min" },
        { label: "Max age", value: "12 h 30 min" },
      ]);
    });
    it.each([
      ["Single", "Single source"], ["PrimaryOnly", "Primary source only"], ["SecondaryOnly", "Secondary source only"],
      ["DualAgreed", "Both sources agree"], ["DualDiverged", "Sources diverge"], ["Terminal", "Halted"],
      ["SomethingNew", "SomethingNew"], ["__proto__", "__proto__"],
    ])("maps mode %s", (mode, text) => {
      expect(oracleModeLabel(mode)).toBe(text);
    });
    it("renders a source contract: short, full in title, linked on the right network", () => {
      const details = { oracle: A, ageSeconds: "211", maxAgeSeconds: "720", metadataMatches: true };
      const main = formatDetails({ key: "oracle:xlm:primary", category: "oracle", details }, "mainnet").primary;
      expect(main[0]).toEqual({ label: "Source contract", value: "CAFJZQ…N34DLN", title: A, href: `https://stellar.expert/explorer/public/contract/${A}` });
      expect(main.slice(1).map((r) => r.value)).toEqual(["3 min", "12 min", "Verified"]);
      expect(formatDetails({ key: "oracle:xlm:primary", category: "oracle", details }, "testnet").primary[0]?.href).toContain("/explorer/testnet/contract/");
      expect(formatDetails({ key: "oracle:xlm:primary", category: "oracle", details }).primary[0]).not.toHaveProperty("href");
    });
    it("never links a value that is not a contract ID", () => {
      for (const bad of ["javascript:alert(1)", `${A}/../x`, A.toLowerCase(), `G${A.slice(1)}`, A.slice(1), ""]) {
        const row = formatDetails({ key: "oracle:xlm:secondary", category: "oracle", details: { oracle: bad } }, "mainnet").primary[0];
        expect(row).toEqual({ label: "Source contract", value: bad });
      }
    });
    it("shows a metadata mismatch", () => {
      const { primary } = formatDetails({ key: "oracle:xlm:secondary", category: "oracle", details: { metadataMatches: false } });
      expect(primary).toEqual([{ label: "Metadata", value: "Mismatch" }]);
    });
  });
});
