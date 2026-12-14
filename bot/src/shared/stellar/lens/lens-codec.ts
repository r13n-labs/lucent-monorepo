import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

/**
 * Encoding of the lens contract's arguments and strict decoding of its results.
 *
 * The decoder takes the contract's `scVal` and narrows it with explicit checks; a result that does
 * not have exactly the expected shape throws `LensDecodeError`, which the guard treats like any
 * other lens failure (fall back to individual reads). The contract's ABI is pinned by the lens
 * Wasm hash the keeper verifies on chain.
 */

/** The only lens ABI this decoder understands (`LENS_VERSION` in the contract). */
export const SUPPORTED_LENS_VERSION = 1;

export class LensDecodeError extends Error {}

/** A sub-read the lens could not produce, with the lens's failure code. */
export class LensFieldError extends Error {
  constructor(
    readonly field: string,
    readonly code: number | null,
  ) {
    super(
      code === null
        ? `lens field ${field} was not read`
        : `lens field ${field} failed with code ${code}`,
    );
  }
}

/** One field of a lens view: a value, a failed sub-read, or a field that did not apply. */
export type LensRead<T> =
  | { kind: "ok"; value: T }
  | { kind: "failed"; code: number }
  | { kind: "skipped" };

export function requireValue<T>(field: string, read: LensRead<T>): T {
  if (read.kind === "ok") return read.value;
  throw new LensFieldError(field, read.kind === "failed" ? read.code : null);
}

// ---------------------------------------------------------------------------------------------
// Encoding

/** A Soroban struct: a map with symbol keys in ascending order, as the host requires. */
export function structScVal(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map(
        (key) =>
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol(key),
            val: fields[key] ?? xdr.ScVal.scvVoid(),
          }),
      ),
  );
}

export type LiquidationLensTargets = {
  branchManager: string;
  troveManager: string;
  sortedTroves: string;
  priceFeed: string;
  stabilityPool: string;
};

export function liquidationViewArguments(targets: LiquidationLensTargets): xdr.ScVal[] {
  return [
    structScVal({
      branch_manager: new Address(targets.branchManager).toScVal(),
      price_feed: new Address(targets.priceFeed).toScVal(),
      sorted_troves: new Address(targets.sortedTroves).toScVal(),
      stability_pool: new Address(targets.stabilityPool).toScVal(),
      trove_manager: new Address(targets.troveManager).toScVal(),
    }),
  ];
}

export type RedemptionLensBranch = {
  token: string;
  branchManager: string;
  troveManager: string;
  sortedTroves: string;
};

export function redemptionViewArguments(input: {
  registry: string;
  branches: readonly RedemptionLensBranch[];
  requestedDebt: bigint;
  maxTargets: number;
}): xdr.ScVal[] {
  return [
    new Address(input.registry).toScVal(),
    xdr.ScVal.scvVec(
      input.branches.map((branch) =>
        structScVal({
          branch_manager: new Address(branch.branchManager).toScVal(),
          sorted_troves: new Address(branch.sortedTroves).toScVal(),
          token: new Address(branch.token).toScVal(),
          trove_manager: new Address(branch.troveManager).toScVal(),
        }),
      ),
    ),
    nativeToScVal(input.requestedDebt, { type: "i128" }),
    xdr.ScVal.scvU32(input.maxTargets),
  ];
}

// ---------------------------------------------------------------------------------------------
// Decoding

function decodeError(path: string, expected: string): LensDecodeError {
  return new LensDecodeError(`lens result ${path} is not ${expected}`);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw decodeError(path, "a struct");
  }
  return Object.fromEntries(Object.entries(value));
}

function member(record: Record<string, unknown>, key: string, path: string): unknown {
  if (!Object.hasOwn(record, key)) throw decodeError(`${path}.${key}`, "present");
  return record[key];
}

const asBigint = (value: unknown, path: string): bigint => {
  if (typeof value !== "bigint") throw decodeError(path, "an integer");
  return value;
};
const asU32 = (value: unknown, path: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw decodeError(path, "a u32");
  }
  return value;
};
const asBoolean = (value: unknown, path: string): boolean => {
  if (typeof value !== "boolean") throw decodeError(path, "a boolean");
  return value;
};
const asString = (value: unknown, path: string): string => {
  if (typeof value !== "string") throw decodeError(path, "a string");
  return value;
};
const asOptionU32 = (value: unknown, path: string): number | null =>
  value === null || value === undefined ? null : asU32(value, path);

export type Decoder<T> = (value: unknown, path: string) => T;

/** A `Read*` contract enum: `Ok(v)`, `Failed(code)` or `Skipped`, as native `[Symbol, ...payload]`. */
function readOf<T>(decode: Decoder<T>): Decoder<LensRead<T>> {
  return (value, path) => {
    if (!Array.isArray(value)) throw decodeError(path, "a read result");
    const [tag, payload] = value;
    if (tag === "Ok" && value.length === 2) return { kind: "ok", value: decode(payload, path) };
    if (tag === "Failed" && value.length === 2) {
      return { kind: "failed", code: asU32(payload, `${path}.code`) };
    }
    if (tag === "Skipped" && value.length === 1) return { kind: "skipped" };
    throw decodeError(path, "Ok, Failed or Skipped");
  };
}

export type LensPriceFetch = { newFailure: boolean; price: bigint; updatedAt: bigint };

const decodePriceFetch: Decoder<LensPriceFetch> = (value, path) => {
  const record = asRecord(value, path);
  const price = asRecord(member(record, "price", path), `${path}.price`);
  return {
    newFailure: asBoolean(member(record, "new_failure", path), `${path}.new_failure`),
    price: asBigint(member(price, "price", `${path}.price`), `${path}.price.price`),
    updatedAt: asBigint(member(price, "updated_at", `${path}.price`), `${path}.price.updated_at`),
  };
};

export type LensRegisteredBranch = {
  token: string;
  troveManager: string;
  troveNft: string;
  stabilityPool: string;
  borrowerOperations: string;
  activePool: string;
  branchManager: string;
};

const decodeRegisteredBranch: Decoder<LensRegisteredBranch> = (value, path) => {
  const record = asRecord(value, path);
  const text = (key: string) => asString(member(record, key, path), `${path}.${key}`);
  return {
    token: text("token"),
    troveManager: text("trove_manager"),
    troveNft: text("trove_nft"),
    stabilityPool: text("stability_pool"),
    borrowerOperations: text("borrower_operations"),
    activePool: text("active_pool"),
    branchManager: text("branch_manager"),
  };
};

export type LensRedemptionState = {
  totalDebt: bigint;
  unbackedDebt: bigint;
  price: bigint;
  redemptionFeeFloor: bigint;
  redeemable: boolean;
  newShutdown: boolean;
};

const decodeRedemptionState: Decoder<LensRedemptionState> = (value, path) => {
  const record = asRecord(value, path);
  const integer = (key: string) => asBigint(member(record, key, path), `${path}.${key}`);
  return {
    totalDebt: integer("total_debt"),
    unbackedDebt: integer("unbacked_debt"),
    price: integer("price"),
    redemptionFeeFloor: integer("redemption_fee_floor"),
    redeemable: asBoolean(member(record, "redeemable", path), `${path}.redeemable`),
    newShutdown: asBoolean(member(record, "new_shutdown", path), `${path}.new_shutdown`),
  };
};

export type LensLatestTrove = {
  id: number;
  status: "NonExistent" | "Active" | "Zombie" | "ClosedByOwner" | "ClosedByLiquidation";
  annualInterestRate: bigint;
  updatedAt: bigint;
  entireCollateral: bigint;
  entireDebt: bigint;
};

const TROVE_STATUSES = [
  "NonExistent",
  "Active",
  "Zombie",
  "ClosedByOwner",
  "ClosedByLiquidation",
] as const;

const decodeLatestTrove: Decoder<LensLatestTrove> = (value, path) => {
  const record = asRecord(value, path);
  const trove = asRecord(member(record, "trove", path), `${path}.trove`);
  const statusValue = member(trove, "status", `${path}.trove`);
  const statusTag = Array.isArray(statusValue) ? statusValue[0] : undefined;
  const status = TROVE_STATUSES.find((candidate) => candidate === statusTag);
  if (status === undefined) throw decodeError(`${path}.trove.status`, "a trove status");
  return {
    id: asU32(member(trove, "id", `${path}.trove`), `${path}.trove.id`),
    status,
    annualInterestRate: asBigint(
      member(trove, "annual_interest_rate", `${path}.trove`),
      `${path}.trove.annual_interest_rate`,
    ),
    updatedAt: asBigint(member(trove, "updated_at", `${path}.trove`), `${path}.trove.updated_at`),
    entireCollateral: asBigint(
      member(record, "entire_collateral", path),
      `${path}.entire_collateral`,
    ),
    entireDebt: asBigint(member(record, "entire_debt", path), `${path}.entire_debt`),
  };
};

const readBigint = readOf(asBigint);
const readU32 = readOf(asU32);
const readBoolean = readOf(asBoolean);
const readString = readOf(asString);

export type LiquidationLensView = {
  lensVersion: number;
  ledgerSequence: number;
  ledgerTimestamp: bigint;
  minimumCollateralRatio: LensRead<bigint>;
  shutdownTime: LensRead<bigint>;
  shutdownPrice: LensRead<bigint>;
  fetchedPrice: LensRead<LensPriceFetch>;
  activeCount: LensRead<bigint>;
  lastZombieTrove: LensRead<number | null>;
  branchManagerVersion: LensRead<number>;
  troveManagerVersion: LensRead<number>;
  sortedTrovesVersion: LensRead<number>;
  priceFeedVersion: LensRead<number>;
  stabilityPoolDeposits: LensRead<bigint>;
  bootstrapping: LensRead<boolean>;
  mintingDebtAllowed: LensRead<boolean>;
  pauseGuardian: LensRead<string>;
};

export function decodeLiquidationView(retval: xdr.ScVal): LiquidationLensView {
  const record = asRecord(scValToNative(retval), "liquidation_view");
  const at = (key: string) => member(record, key, "liquidation_view");
  const path = (key: string) => `liquidation_view.${key}`;
  return {
    lensVersion: asU32(at("lens_version"), path("lens_version")),
    ledgerSequence: asU32(at("ledger_sequence"), path("ledger_sequence")),
    ledgerTimestamp: asBigint(at("ledger_timestamp"), path("ledger_timestamp")),
    minimumCollateralRatio: readBigint(
      at("minimum_collateral_ratio"),
      path("minimum_collateral_ratio"),
    ),
    shutdownTime: readBigint(at("shutdown_time"), path("shutdown_time")),
    shutdownPrice: readBigint(at("shutdown_price"), path("shutdown_price")),
    fetchedPrice: readOf(decodePriceFetch)(at("fetched_price"), path("fetched_price")),
    activeCount: readBigint(at("active_count"), path("active_count")),
    lastZombieTrove: readOf(asOptionU32)(at("last_zombie_trove"), path("last_zombie_trove")),
    branchManagerVersion: readU32(at("branch_manager_version"), path("branch_manager_version")),
    troveManagerVersion: readU32(at("trove_manager_version"), path("trove_manager_version")),
    sortedTrovesVersion: readU32(at("sorted_troves_version"), path("sorted_troves_version")),
    priceFeedVersion: readU32(at("price_feed_version"), path("price_feed_version")),
    stabilityPoolDeposits: readBigint(
      at("stability_pool_deposits"),
      path("stability_pool_deposits"),
    ),
    bootstrapping: readBoolean(at("bootstrapping"), path("bootstrapping")),
    mintingDebtAllowed: readBoolean(at("minting_debt_allowed"), path("minting_debt_allowed")),
    pauseGuardian: readString(at("pause_guardian"), path("pause_guardian")),
  };
}

export type LensWalkEnd =
  | { kind: "complete" }
  | { kind: "truncated" }
  | { kind: "failed"; code: number };

export type LensTroveRead = { troveId: number; trove: LensRead<LensLatestTrove> };

export type RedemptionLensBranchView = {
  token: string;
  registered: LensRead<LensRegisteredBranch>;
  active: LensRead<boolean>;
  state: LensRead<LensRedemptionState>;
  redemptionPrice: LensRead<bigint>;
  lastZombieTrove: LensRead<number | null>;
  head: LensRead<number | null>;
  targets: LensTroveRead[];
  walkEnd: LensWalkEnd;
  ratePreview: LensRead<bigint>;
};

export type RedemptionLensView = {
  lensVersion: number;
  ledgerSequence: number;
  ledgerTimestamp: bigint;
  registryVersion: LensRead<number>;
  starUsd: LensRead<string>;
  tokens: LensRead<string[]>;
  baseRate: LensRead<bigint>;
  decayedBaseRate: LensRead<bigint>;
  iterationLimit: LensRead<number>;
  allocatedDebt: LensRead<bigint>;
  branches: RedemptionLensBranchView[];
};

const decodeWalkEnd: Decoder<LensWalkEnd> = (value, path) => {
  if (!Array.isArray(value)) throw decodeError(path, "a walk end");
  const [tag, payload] = value;
  if (tag === "Complete" && value.length === 1) return { kind: "complete" };
  if (tag === "Truncated" && value.length === 1) return { kind: "truncated" };
  if (tag === "Failed" && value.length === 2) {
    return { kind: "failed", code: asU32(payload, `${path}.code`) };
  }
  throw decodeError(path, "Complete, Truncated or Failed");
};

const decodeAddresses: Decoder<string[]> = (value, path) => {
  if (!Array.isArray(value)) throw decodeError(path, "a list");
  return value.map((item, index) => asString(item, `${path}[${index}]`));
};

function decodeArray<T>(value: unknown, path: string, decode: Decoder<T>): T[] {
  if (!Array.isArray(value)) throw decodeError(path, "a list");
  return value.map((item, index) => decode(item, `${path}[${index}]`));
}

const decodeRedemptionBranch: Decoder<RedemptionLensBranchView> = (value, path) => {
  const record = asRecord(value, path);
  const at = (key: string) => member(record, key, path);
  const sub = (key: string) => `${path}.${key}`;
  return {
    token: asString(at("token"), sub("token")),
    registered: readOf(decodeRegisteredBranch)(at("registered"), sub("registered")),
    active: readBoolean(at("active"), sub("active")),
    state: readOf(decodeRedemptionState)(at("state"), sub("state")),
    redemptionPrice: readBigint(at("redemption_price"), sub("redemption_price")),
    lastZombieTrove: readOf(asOptionU32)(at("last_zombie_trove"), sub("last_zombie_trove")),
    head: readOf(asOptionU32)(at("head"), sub("head")),
    targets: decodeArray(at("targets"), sub("targets"), (item, itemPath) => {
      const entry = asRecord(item, itemPath);
      return {
        troveId: asU32(member(entry, "trove_id", itemPath), `${itemPath}.trove_id`),
        trove: readOf(decodeLatestTrove)(member(entry, "trove", itemPath), `${itemPath}.trove`),
      };
    }),
    walkEnd: decodeWalkEnd(at("walk_end"), sub("walk_end")),
    ratePreview: readBigint(at("rate_preview"), sub("rate_preview")),
  };
};

export function decodeRedemptionView(retval: xdr.ScVal): RedemptionLensView {
  const record = asRecord(scValToNative(retval), "redemption_view");
  const at = (key: string) => member(record, key, "redemption_view");
  const path = (key: string) => `redemption_view.${key}`;
  return {
    lensVersion: asU32(at("lens_version"), path("lens_version")),
    ledgerSequence: asU32(at("ledger_sequence"), path("ledger_sequence")),
    ledgerTimestamp: asBigint(at("ledger_timestamp"), path("ledger_timestamp")),
    registryVersion: readU32(at("registry_version"), path("registry_version")),
    starUsd: readString(at("star_usd"), path("star_usd")),
    tokens: readOf(decodeAddresses)(at("tokens"), path("tokens")),
    baseRate: readBigint(at("base_rate"), path("base_rate")),
    decayedBaseRate: readBigint(at("decayed_base_rate"), path("decayed_base_rate")),
    iterationLimit: readU32(at("iteration_limit"), path("iteration_limit")),
    allocatedDebt: readBigint(at("allocated_debt"), path("allocated_debt")),
    branches: decodeArray(at("branches"), path("branches"), decodeRedemptionBranch),
  };
}
