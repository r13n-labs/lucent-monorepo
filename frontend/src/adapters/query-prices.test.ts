import { afterEach, expect, it, vi } from "vitest";
import type { SanitizedDeployment } from "@/config/types.ts";
import { RATE_SCALE } from "@/domain/precision.ts";
vi.mock("./wallet.ts", () => ({ signTransactionXdr: vi.fn() }));
vi.mock("./clients.ts", () => ({ viewMethod: vi.fn() }));
import { viewMethod } from "./clients.ts";
import { fetchBranchSnapshot } from "./query.ts";

afterEach(() => vi.mocked(viewMethod).mockReset());

const config = {
  contracts: {
    branch_manager: "BRANCH", trove_manager: "TROVES", active_pool: "ACTIVE",
    default_pool: "DEFAULT", stability_pool: "STABILITY",
  },
  risk_parameters: {
    minimum_collateral_ratio: "110000000000000",
    critical_collateral_ratio: "150000000000000",
    debt_cap: "10000000000",
    minimum_stability_pool_balance: "100",
    minimum_debt: "1000",
    batch_collateral_ratio_buffer: "5000000000000",
    upfront_interest_period: "604800",
  },
} as SanitizedDeployment;

it.each(["live", "shutdown", "new-failure", "debt-free"])(
  "uses one quote for snapshot valuation, eligibility and debt: %s",
  async (state) => {
    const shutdown = state === "shutdown";
    const failed = state === "new-failure";
    const debt = state === "debt-free" ? 0n : 500n;
    const reads: Record<string, unknown> = {
      "BRANCH:minting_debt_allowed": !shutdown,
      "BRANCH:shutdown_time": shutdown ? 1000n : 0n,
      "BRANCH:redemption_state": { value: {
        price: shutdown ? 0n : 100n * RATE_SCALE,
        total_debt: debt,
        redeemable: !shutdown && !failed,
        new_shutdown: failed,
      } },
      "BRANCH:shutdown_price": 99n * RATE_SCALE,
      "BRANCH:redemption_price": 102n * RATE_SCALE,
      "ACTIVE:accounted_collateral": 20n,
      "ACTIVE:aggregate_debt_state": { value: {
        recorded_debt: 400n, weighted_debt_sum: 1200n, weighted_batch_fee_sum: 5n, total_debt_taken: 390n,
      } },
      "DEFAULT:accounted_collateral": 10n,
      "TROVES:active_count": 2n,
      "STABILITY:total_deposits": 100n,
      "STABILITY:collateral_balance": 5n,
    };
    vi.mocked(viewMethod).mockImplementation(async (_config, contract, method) => {
      const key = `${contract}:${method}`;
      if (!(key in reads)) throw new Error(`unexpected separate quote: ${key}`);
      return reads[key] as never;
    });
    const snapshot = await fetchBranchSnapshot(config);
    expect(snapshot).toMatchObject({
      price: (shutdown ? 99n : 100n) * RATE_SCALE,
      redemptionPrice: (shutdown ? 99n : failed ? 100n : 102n) * RATE_SCALE,
      totalDebt: debt,
      borrowTerms: { recordedDebt: 400n, weightedDebt: 1200n, weightedBatchFee: 5n, principal: 390n, feePeriod: 604800n },
      redeemable: !shutdown && !failed,
      tcr: debt === 0n ? (1n << 127n) - 1n : 30n * (shutdown ? 99n : 100n) * RATE_SCALE / debt,
      lifecycle: shutdown ? "shutdown" : "active",
    });
    expect(vi.mocked(viewMethod).mock.calls.filter((call) => call[2] === "redemption_state")).toHaveLength(1);
    expect(vi.mocked(viewMethod).mock.calls.filter((call) => call[2] === "redemption_price")).toHaveLength(shutdown || failed ? 0 : 1);
  },
);
