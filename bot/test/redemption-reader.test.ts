import { describe, expect, it } from "vitest";

import { readWithinLedgerSpan } from "../src/redemption/stellar/redemption-reader.js";

describe("redemption snapshot ledger consistency", () => {
  it("records a bounded range when one ledger closes mid-snapshot", async () => {
    const ledgers = [10, 11, 12, 12];
    const reads: number[] = [];
    const result = await readWithinLedgerSpan(
      async () => {
        const ledger = ledgers.shift();
        if (ledger === undefined) throw new Error("missing test ledger");
        return ledger;
      },
      async (ledger) => {
        reads.push(ledger);
        return `ledger-${ledger}`;
      },
    );

    expect(result).toEqual({ value: "ledger-10", ledgerStart: 10, ledgerEnd: 11, ledgerSpan: 1 });
    expect(reads).toEqual([10]);
  });

  it("retries the complete read when the configured ledger span is exceeded", async () => {
    const ledgers = [10, 12, 13, 13];
    const reads: number[] = [];
    const result = await readWithinLedgerSpan(
      async () => {
        const ledger = ledgers.shift();
        if (ledger === undefined) throw new Error("missing test ledger");
        return ledger;
      },
      async (ledger) => {
        reads.push(ledger);
        return `ledger-${ledger}`;
      },
    );

    expect(result).toEqual({ value: "ledger-13", ledgerStart: 13, ledgerEnd: 13, ledgerSpan: 0 });
    expect(reads).toEqual([10, 13]);
  });

  it("fails closed after repeated ledger drift", async () => {
    const ledgers = [10, 12, 13, 15];
    await expect(
      readWithinLedgerSpan(
        async () => {
          const ledger = ledgers.shift();
          if (ledger === undefined) throw new Error("missing test ledger");
          return ledger;
        },
        async (ledger) => ledger,
        1,
        2,
      ),
    ).rejects.toThrow(/exceeded its ledger-span limit/);
  });
});
