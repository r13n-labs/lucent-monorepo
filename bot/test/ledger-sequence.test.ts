import { describe, expect, it } from "vitest";

import { latestLedgerSequence } from "../src/shared/stellar/ledger-sequence.js";

const health = (latestLedger: number, status: "healthy" = "healthy") => ({
  getHealth: async () => ({ status, latestLedger, oldestLedger: 1, ledgerRetentionWindow: 10 }),
});

describe("latestLedgerSequence", () => {
  it("returns the sequence getHealth reports", async () => {
    await expect(latestLedgerSequence(health(65_650_059))).resolves.toBe(65_650_059);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects the implausible ledger %s", async (value) => {
    await expect(latestLedgerSequence(health(value))).rejects.toThrow(/positive latest ledger/);
  });

  it("rejects an RPC that does not call itself healthy", async () => {
    const unhealthy = {
      getHealth: async () => ({
        status: "behind",
        latestLedger: 10,
        oldestLedger: 1,
        ledgerRetentionWindow: 10,
      }),
    };
    // @ts-expect-error a real RPC could answer with a status outside the SDK's declared type
    await expect(latestLedgerSequence(unhealthy)).rejects.toThrow(/status healthy/);
  });
});
