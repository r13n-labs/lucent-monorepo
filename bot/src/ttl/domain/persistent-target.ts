export const LUCENT_PERSISTENT_LAYOUT_PROVENANCE = {
  sourceCommit: "5af12d1a45b538f63cda9df142c8234e327876f1",
  sorobanSdk: "26.1.1",
  stellarTokens: "0.7.2",
  storageVersions: {
    borrowerOperations: 2,
    collateralSurplusPool: 1,
    sortedTroves: 2,
    stabilityPool: 1,
    troveManager: 3,
    troveNft: 1,
  },
  semanticUserRenewalMethods: {
    extendTroveTtl: true,
    extendDepositorTtl: true,
    extendClaimTtl: true,
  },
} as const;

/**
 * Persistent storage layout of the owner-approved mainnet-v1 build (source commit 7c2dfe8).
 * Key names and shapes are unchanged from the legacy layout; every storage version restarted
 * at 1 with the mainnet version reset, and StabilityPool::extend_depositor_ttl is exposed.
 */
export const LUCENT_MAINNET_PERSISTENT_LAYOUT_PROVENANCE = {
  sourceCommit: "7c2dfe8db70fb4c00e1e29c88ebf710ba56f2a3d",
  sorobanSdk: "26.1.1",
  stellarTokens: "0.7.2",
  storageVersions: {
    borrowerOperations: 1,
    collateralSurplusPool: 1,
    sortedTroves: 1,
    stabilityPool: 1,
    troveManager: 1,
    troveNft: 1,
  },
  semanticUserRenewalMethods: {
    extendTroveTtl: true,
    extendDepositorTtl: true,
    extendClaimTtl: true,
  },
} as const;

export type LucentPersistentLayoutProvenance = {
  readonly sourceCommit: string;
  readonly sorobanSdk: string;
  readonly stellarTokens: string;
  readonly storageVersions: Readonly<
    Record<keyof typeof LUCENT_PERSISTENT_LAYOUT_PROVENANCE.storageVersions, number>
  >;
  readonly semanticUserRenewalMethods: Readonly<
    Record<keyof typeof LUCENT_PERSISTENT_LAYOUT_PROVENANCE.semanticUserRenewalMethods, boolean>
  >;
};

/** Exact source-commit match; unknown commits have no persistent layout and stay unsupported. */
export function persistentLayoutProvenance(
  sourceCommit: string | null | undefined,
  localBuild = false,
): LucentPersistentLayoutProvenance | null {
  if (localBuild && sourceCommit) {
    return { ...LUCENT_MAINNET_PERSISTENT_LAYOUT_PROVENANCE, sourceCommit };
  }
  for (const layout of [
    LUCENT_PERSISTENT_LAYOUT_PROVENANCE,
    LUCENT_MAINNET_PERSISTENT_LAYOUT_PROVENANCE,
  ] as readonly LucentPersistentLayoutProvenance[]) {
    if (layout.sourceCommit === sourceCommit) return layout;
  }
  return null;
}

export type LucentPersistentKeySpec =
  | { kind: "trove"; troveId: number }
  | { kind: "trove_batch"; manager: string }
  | { kind: "trove_batch_members"; manager: string }
  | { kind: "interest_delegate"; troveId: number }
  | { kind: "interest_batch_manager"; manager: string }
  | { kind: "sorted_node"; troveId: number }
  | { kind: "stability_collateral_sum"; scale: bigint }
  | { kind: "stability_yield_sum"; scale: bigint }
  | { kind: "stability_deposit"; depositor: string }
  | { kind: "collateral_surplus_claim"; account: string }
  | { kind: "nft_owner"; troveId: number }
  | { kind: "nft_balance"; owner: string };

export type LucentPersistentTargetSource =
  | "trove-reconciliation"
  | "durable-event"
  | "reviewed-seed"
  | "derived-reward-scale";

export type LucentPersistentTargetLifecycle = "required" | "retired" | "optional-if-present";

export type LucentPersistentTarget = {
  id: string;
  branchId: string;
  contractId: string;
  ledgerKeyXdr: string;
  key: LucentPersistentKeySpec;
  source: LucentPersistentTargetSource;
  lifecycle: LucentPersistentTargetLifecycle;
  proofLedger: bigint;
};

function positiveU32(value: number, field: string): string {
  if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    throw new RangeError(`${field} must be a positive u32`);
  }
  return value.toString();
}

function u64(value: bigint, field: string): string {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`${field} must be a u64`);
  }
  return value.toString();
}

export function persistentKeySemanticId(branchId: string, key: LucentPersistentKeySpec): string {
  switch (key.kind) {
    case "trove":
    case "interest_delegate":
    case "sorted_node":
    case "nft_owner":
      return `${branchId}:${key.kind}:${positiveU32(key.troveId, "troveId")}`;
    case "trove_batch":
    case "trove_batch_members":
    case "interest_batch_manager":
      return `${branchId}:${key.kind}:${key.manager}`;
    case "stability_collateral_sum":
    case "stability_yield_sum":
      return `${branchId}:${key.kind}:${u64(key.scale, "scale")}`;
    case "stability_deposit":
      return `${branchId}:${key.kind}:${key.depositor}`;
    case "collateral_surplus_claim":
      return `${branchId}:${key.kind}:${key.account}`;
    case "nft_balance":
      return `${branchId}:${key.kind}:${key.owner}`;
  }
}
