import { afterEach, describe, expect, it, vi } from "vitest";

import type { SanitizedDeployment } from "@/config/types.ts";

const viewMethod = vi.fn();

vi.mock("./clients.ts", () => ({ viewMethod }));

const config = { contracts: { trove_manager: "TROVE_MANAGER" } } as SanitizedDeployment;

describe("effectiveTroveRate", () => {
  afterEach(() => {
    viewMethod.mockReset();
  });

  it("uses the trove rate for non-batched troves", async () => {
    const { effectiveTroveRate } = await import("./trove-rate.ts");
    await expect(
      effectiveTroveRate(config, { annual_interest_rate: "5000000000000", batch_manager: null }),
    ).resolves.toBe(5_000_000_000_000n);
    expect(viewMethod).not.toHaveBeenCalled();
  });

  it("uses latest_batch for batched troves because latest_trove carries the stale raw rate", async () => {
    const { effectiveTroveRate } = await import("./trove-rate.ts");
    viewMethod.mockResolvedValue({ batch: { annual_interest_rate: "7000000000000" } });

    await expect(
      effectiveTroveRate(config, { annual_interest_rate: "5000000000000", batch_manager: "GBATCH" }),
    ).resolves.toBe(7_000_000_000_000n);
    expect(viewMethod).toHaveBeenCalledWith(config, "TROVE_MANAGER", "latest_batch", { manager: "GBATCH" });
  });
});

