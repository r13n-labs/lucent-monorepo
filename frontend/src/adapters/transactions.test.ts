import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadMainnetConfig } from "@/config/load-config.ts";
import { parseToken } from "@/domain/format.ts";

import { assembleMethod } from "./clients.ts";
import { fetchOpenVaultOrderingHint } from "./ordering-hint-rpc.ts";
import { simulateAdjustVault } from "./transactions.ts";

vi.mock("./clients.ts", () => ({ assembleMethod: vi.fn() }));
vi.mock("./ordering-hint-rpc.ts", () => ({ fetchOpenVaultOrderingHint: vi.fn() }));

const config = loadMainnetConfig();
const vault = { id: 2, status: "Zombie", batchManager: null, annualInterestRate: 3_000_000_000_000n } as const;
const borrow = {
  vault,
  collateralDeposit: 0n,
  collateralWithdrawal: 0n,
  debtIncrease: parseToken("10"),
  debtRepayment: 0n,
  maximumUpfrontFee: parseToken("0.01"),
};

describe("adjust_trove ordering", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(fetchOpenVaultOrderingHint).mockResolvedValue({ next_id: 1 });
  });

  it("inserts a reactivated vault at its existing rate without requesting a rate change", async () => {
    await simulateAdjustVault(config, "OWNER", borrow);
    expect(fetchOpenVaultOrderingHint).toHaveBeenCalledWith(config, vault.annualInterestRate, {
      excludeId: 2, insertId: 2,
    });
    expect(assembleMethod).toHaveBeenCalledWith(
      config, config.contracts.borrower_operations, "OWNER", "adjust_trove",
      { request: {
        caller: "OWNER", trove_id: 2, new_annual_rate: undefined,
        adjustment: {
          collateral_deposit: 0n, collateral_withdrawal: 0n,
          debt_increase: 100_000_000n, debt_repayment: 0n,
        },
        maximum_upfront_fee: borrow.maximumUpfrontFee,
        ordering_hint: { previous_id: null, next_id: 1 },
      } },
    );
  });

  it("skips the lookup for an active vault borrowing at the same rate", async () => {
    await simulateAdjustVault(config, "OWNER", { ...borrow, vault: { ...vault, status: "Active" } });
    expect(fetchOpenVaultOrderingHint).not.toHaveBeenCalled();
  });

  it("rejects manual rate changes on managed vaults before an RPC lookup", async () => {
    await expect(simulateAdjustVault(config, "OWNER", {
      ...borrow, vault: { ...vault, status: "Active", batchManager: "BATCH" },
      debtIncrease: 0n, newAnnualRate: 4_000_000_000_000n,
    })).rejects.toThrow(/batch manager/);
    expect(fetchOpenVaultOrderingHint).not.toHaveBeenCalled();
    expect(assembleMethod).not.toHaveBeenCalled();
  });

  it("uses the new rate for an explicit rate change", async () => {
    const newAnnualRate = 4_000_000_000_000n;
    await simulateAdjustVault(config, "OWNER", {
      ...borrow, vault: { ...vault, status: "Active" }, debtIncrease: 0n, newAnnualRate,
    });
    expect(fetchOpenVaultOrderingHint).toHaveBeenCalledWith(config, newAnnualRate, {
      excludeId: 2, insertId: 2,
    });
  });
});
