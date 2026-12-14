import type { Keypair } from "@stellar/stellar-sdk";
import { RATE_SCALE, USER_MAX_FEE } from "../constants.js";
import type { Fixture } from "../harness/fixture.js";

export async function openAboveTip(
  fx: Fixture,
  owner: Keypair,
  params: {
    collateral: bigint;
    borrowed: bigint;
    rateBump?: bigint;
    maximumUpfrontFee?: bigint;
  },
): Promise<{ id: number; debt: bigint; collateral: bigint; rate: bigint }> {
  const tip = await fx.clients.highestRateActiveTrove(
    fx.admin,
    fx.deployment.bootstrap.trove_id,
  );
  const tipLatest = await fx.clients.latestTrove(fx.admin, tip);
  const tipRate = BigInt(String(tipLatest.trove.annual_interest_rate ?? 0));
  const rate = tipRate + (params.rateBump ?? RATE_SCALE / 100n);
  const opened = await fx.clients.openTrove(owner, {
    collateral: params.collateral,
    borrowed: params.borrowed,
    annualRate: rate,
    maximumUpfrontFee: params.maximumUpfrontFee ?? USER_MAX_FEE * 10n,
    orderingHint: { previous_id: tip, next_id: null },
  });
  return { ...opened, rate };
}

export function asTotals(raw: unknown): {
  debt_offset: bigint;
  debt_redistributed: bigint;
  collateral_to_sp: bigint;
  collateral_redistributed: bigint;
  collateral_surplus: bigint;
  collateral_compensation: bigint;
  troves_liquidated: number;
} {
  const r = raw as Record<string, unknown>;
  return {
    debt_offset: BigInt(String(r.debt_offset ?? 0)),
    debt_redistributed: BigInt(String(r.debt_redistributed ?? 0)),
    collateral_to_sp: BigInt(String(r.collateral_to_sp ?? 0)),
    collateral_redistributed: BigInt(String(r.collateral_redistributed ?? 0)),
    collateral_surplus: BigInt(String(r.collateral_surplus ?? 0)),
    collateral_compensation: BigInt(String(r.collateral_compensation ?? 0)),
    troves_liquidated: Number(r.troves_liquidated ?? 0),
  };
}
