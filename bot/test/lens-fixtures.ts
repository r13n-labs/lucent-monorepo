import { createHash } from "node:crypto";

import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

import type { NormalizedDeployment } from "../src/shared/config/deployment-types.js";
import type { FakeSorobanRpc } from "./fake-soroban-rpc.js";

/**
 * Independent test-side encoders for the lens contract's results. They build the `scVal` the
 * contract's ABI produces (structs as maps with ascending symbol keys, enums as `[Symbol, ...]`)
 * without using the keeper's own codec, so the decoder is tested against the ABI and not itself.
 */
const symbol = (name: string) => xdr.ScVal.scvSymbol(name);
export const ok = (value: xdr.ScVal) => xdr.ScVal.scvVec([symbol("Ok"), value]);
export const failed = (code: number) =>
  xdr.ScVal.scvVec([symbol("Failed"), xdr.ScVal.scvU32(code)]);
export const skipped = () => xdr.ScVal.scvVec([symbol("Skipped")]);
export const unit = (name: string) => xdr.ScVal.scvVec([symbol(name)]);
export const u32 = (value: number) => xdr.ScVal.scvU32(value);
export const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
export const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
export const bool = (value: boolean) => xdr.ScVal.scvBool(value);
export const address = (value: string) => new Address(value).toScVal();
export const optionU32 = (value: number | null) =>
  value === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvU32(value);
export const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map(
        (key) => new xdr.ScMapEntry({ key: symbol(key), val: fields[key] ?? xdr.ScVal.scvVoid() }),
      ),
  );

export type LiquidationViewValues = {
  ledgerSequence: number;
  price: bigint;
  updatedAt: bigint;
  newFailure: boolean;
  shutdownTime: bigint;
  shutdownPrice: bigint;
  minimumCollateralRatio: bigint;
  activeCount: bigint;
  lastZombieTrove: number | null;
  versions: {
    branchManager: number;
    troveManager: number;
    sortedTroves: number;
    priceFeed: number;
  };
  stabilityPoolDeposits: bigint;
  bootstrapping: boolean;
  mintingDebtAllowed: boolean;
  pauseGuardian: string;
};

/** Values equal to `installBranchWorld`'s individual handlers, so a cross-check agrees. */
export function matchingLiquidationValues(input: {
  ledgerSequence: number;
  price: bigint;
  liveNow: bigint;
  pauseGuardian: string;
}): LiquidationViewValues {
  return {
    ledgerSequence: input.ledgerSequence,
    price: input.price,
    updatedAt: input.liveNow,
    newFailure: false,
    shutdownTime: 0n,
    shutdownPrice: 0n,
    minimumCollateralRatio: 132_000_000_000_000n,
    activeCount: 1n,
    lastZombieTrove: null,
    versions: { branchManager: 1, troveManager: 1, sortedTroves: 1, priceFeed: 1 },
    stabilityPoolDeposits: 500_000_0000000n,
    bootstrapping: false,
    mintingDebtAllowed: true,
    pauseGuardian: input.pauseGuardian,
  };
}

export function liquidationView(
  values: LiquidationViewValues,
  overrides: Record<string, xdr.ScVal> = {},
): xdr.ScVal {
  const shutdown = values.shutdownTime > 0n;
  return struct({
    lens_version: u32(1),
    ledger_sequence: u32(values.ledgerSequence),
    ledger_timestamp: u64(values.updatedAt),
    minimum_collateral_ratio: ok(i128(values.minimumCollateralRatio)),
    shutdown_time: ok(u64(values.shutdownTime)),
    shutdown_price: shutdown ? ok(i128(values.shutdownPrice)) : skipped(),
    fetched_price: shutdown
      ? skipped()
      : ok(
          struct({
            new_failure: bool(values.newFailure),
            price: struct({ price: i128(values.price), updated_at: u64(values.updatedAt) }),
          }),
        ),
    active_count: ok(u64(values.activeCount)),
    last_zombie_trove: ok(optionU32(values.lastZombieTrove)),
    branch_manager_version: ok(u32(values.versions.branchManager)),
    trove_manager_version: ok(u32(values.versions.troveManager)),
    sorted_troves_version: ok(u32(values.versions.sortedTroves)),
    price_feed_version: ok(u32(values.versions.priceFeed)),
    stability_pool_deposits: ok(i128(values.stabilityPoolDeposits)),
    bootstrapping: ok(bool(values.bootstrapping)),
    minting_debt_allowed: ok(bool(values.mintingDebtAllowed)),
    pause_guardian: ok(address(values.pauseGuardian)),
    ...overrides,
  });
}

export type RedemptionViewValues = {
  ledgerSequence: number;
  registryVersion: number;
  starUsd: string;
  tokens: string[];
  baseRate: bigint;
  decayedBaseRate: bigint;
  iterationLimit: number;
  allocatedDebt: bigint;
  branch: {
    token: string;
    registered: Record<
      | "token"
      | "troveManager"
      | "troveNft"
      | "stabilityPool"
      | "borrowerOperations"
      | "activePool"
      | "branchManager",
      string
    >;
    active: boolean;
    price: bigint;
    totalDebt: bigint;
    unbackedDebt: bigint;
    feeFloor: bigint;
    redeemable: boolean;
    troves: Array<{ id: number; collateral: bigint; debt: bigint; rate: bigint; status: string }>;
    walkEnd: "Complete" | "Truncated";
    ratePreview: bigint;
  };
};

export function redemptionView(
  values: RedemptionViewValues,
  overrides: Record<string, xdr.ScVal> = {},
): xdr.ScVal {
  const branch = values.branch;
  const first = branch.troves[0]?.id ?? null;
  return struct({
    lens_version: u32(1),
    ledger_sequence: u32(values.ledgerSequence),
    ledger_timestamp: u64(1_700_000_000n),
    registry_version: ok(u32(values.registryVersion)),
    star_usd: ok(address(values.starUsd)),
    tokens: ok(xdr.ScVal.scvVec(values.tokens.map(address))),
    base_rate: ok(i128(values.baseRate)),
    decayed_base_rate: ok(i128(values.decayedBaseRate)),
    iteration_limit: ok(u32(values.iterationLimit)),
    allocated_debt: ok(i128(values.allocatedDebt)),
    branches: xdr.ScVal.scvVec([
      struct({
        token: address(branch.token),
        registered: ok(
          struct({
            token: address(branch.registered.token),
            trove_manager: address(branch.registered.troveManager),
            trove_nft: address(branch.registered.troveNft),
            stability_pool: address(branch.registered.stabilityPool),
            borrower_operations: address(branch.registered.borrowerOperations),
            active_pool: address(branch.registered.activePool),
            branch_manager: address(branch.registered.branchManager),
          }),
        ),
        active: ok(bool(branch.active)),
        state: ok(
          struct({
            total_debt: i128(branch.totalDebt),
            unbacked_debt: i128(branch.unbackedDebt),
            price: i128(branch.price),
            redemption_fee_floor: i128(branch.feeFloor),
            redeemable: bool(branch.redeemable),
            new_shutdown: bool(false),
          }),
        ),
        redemption_price: branch.redeemable ? ok(i128(branch.price)) : skipped(),
        last_zombie_trove: ok(optionU32(null)),
        head: ok(optionU32(first)),
        targets: xdr.ScVal.scvVec(
          branch.troves.map((trove) =>
            struct({
              trove_id: u32(trove.id),
              trove: ok(
                struct({
                  trove: struct({
                    id: u32(trove.id),
                    status: unit(trove.status),
                    annual_interest_rate: i128(trove.rate),
                    updated_at: u64(1_700_000_000n),
                  }),
                  entire_collateral: i128(trove.collateral),
                  entire_debt: i128(trove.debt),
                }),
              ),
            }),
          ),
        ),
        walk_end: unit(branch.walkEnd),
        rate_preview: values.allocatedDebt > 0n ? ok(i128(branch.ratePreview)) : skipped(),
      }),
    ]),
    ...overrides,
  });
}

/** A stand-in lens: its bytes only need to hash to the pin the keeper is configured with. */
export const LENS_WASM_BYTES = Buffer.from("lucent-lens-test-artifact");
export const LENS_WASM_HASH = createHash("sha256").update(LENS_WASM_BYTES).digest("hex");
export const LENS_CONTRACT_ID = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";
const LENS_CODE_KEY = "ab".repeat(32);

/** Deploys the stand-in lens on the fake RPC, so `getContractWasmByContractId` finds its bytes. */
export function installLens(fake: FakeSorobanRpc, wasm: Buffer = LENS_WASM_BYTES): void {
  fake.setWasm(LENS_CODE_KEY, wasm);
  fake.setInstance(LENS_CONTRACT_ID, LENS_CODE_KEY);
}

export type { NormalizedDeployment };
