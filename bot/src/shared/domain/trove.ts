export const RATE_SCALE = 100_000_000_000_000n;
export const TOKEN_SCALE_7 = 10_000_000n;

export type TroveStatus =
  | "NonExistent"
  | "Active"
  | "Zombie"
  | "ClosedByOwner"
  | "ClosedByLiquidation";

export type LatestTrove = {
  id: number;
  status: TroveStatus;
  entireCollateral: bigint;
  entireDebt: bigint;
  annualInterestRate: bigint;
  updatedAt: bigint;
};

export type TroveSnapshot = LatestTrove & {
  branchId: string;
  collateralRatio: bigint | null;
  liquidationPrice: bigint | null;
  liquidatable: boolean;
  nearLiquidation: boolean;
  sourceLedger: bigint;
  observedAt: string;
};

export function isOpenStatus(status: TroveStatus): boolean {
  return status === "Active" || status === "Zombie";
}
