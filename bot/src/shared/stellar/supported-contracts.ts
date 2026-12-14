import type { NormalizedBranch } from "../config/deployment-types.js";

// Current Reflector testnet deployment; the older mock deployment is retired.
export const SUPPORTED_CONTRACTS = {
  sourceCommits: ["5af12d1a45b538f63cda9df142c8234e327876f1"] as readonly string[],
  collateralRegistry: {
    hashes: ["31be7ee1834943db5a0d45ba4cff321f049e8da16420f2ba24c3829d8150f2f4"],
  },
  branchManager: {
    version: 14,
    hashes: ["9dd90ed0be4c9c8628aaaad6f68f7e17fe555f65743299263c692a0bfab30f14"],
  },
  troveManager: {
    version: 6,
    hashes: ["bc7a56d60b4211014c65ad09eefbb941826d0cf9061eb1c9386a8eeb08ffdc76"],
  },
  sortedTroves: {
    version: 3,
    hashes: ["42bcc59e4240972a17f6f8a57f5dc3830b027ec4b8a4916101a412f50517941d"],
  },
  priceFeed: {
    versions: [4] as readonly number[],
    hashes: ["50675fb06f87e40314457539f59db59b5bfb4105f64c3cef82ebb1aeb1d2d7be"],
  },
  activePool: { hashes: ["9235467c8d960ee513d909bdbaee324f3d5496929f01442dc1f334f26ecc0b4d"] },
  defaultPool: { hashes: ["c1b9146d983506bcf4afa862ed4658db8f4d8abc1e666316842f68a513bc7121"] },
  collateralSurplusPool: {
    hashes: ["fca72cf90d1ef7d3a384caf2337bf14bd710d3ab315042144915a610b6bbb17f"],
  },
  stabilityPool: { hashes: ["abfbac5518c6954d4bf70b5e6e21df0b6bbac440dd615242962b5659a3ba6d14"] },
  borrowerOperations: {
    hashes: ["4cbfa4dd03f92655fa8776fe3d5749ee0a17cabe506a16c4aac8dc8d5f071d21"],
  },
  starUsdController: {
    hashes: ["4edf1e634df3d376518e4c322c6dd79969a2f7e9edadc0720ac31445c9110f7e"],
  },
  troveNft: { hashes: ["a2eb391838a7a897d45c5b9371e098f22de4b4784004856dca9604a274dc8e5b"] },
} as const;

/**
 * Exact artifacts of the owner-approved Lucent mainnet deployment
 * (`deployments/mainnet-xlm.json`, source commit 7c2dfe8, "mainnet-v1" version policy).
 * Every hash below was confirmed on-chain read-only and against the manifest. The mainnet
 * build restarted all contract version counters at 1, so versions are only meaningful
 * together with the exact source commit and hashes. The ABI differs from the legacy
 * a326aa49 bindings (renamed roles, new price-feed interface); see
 * `bot/docs/mainnet-interface-review.md`.
 */
export const MAINNET_CONTRACTS = {
  sourceCommits: ["7c2dfe8db70fb4c00e1e29c88ebf710ba56f2a3d"] as readonly string[],
  branchManager: {
    version: 1,
    hashes: [
      "be8731835f7fca248895ef76b5cfd2cb12131f8b361bf714b41891d4c40ac02d",
    ] as readonly string[],
  },
  troveManager: {
    version: 1,
    hashes: [
      "2afe2c00ea3aec0a875b39c427e41dbe3ca55974bb61388b509c6197a7f641ff",
    ] as readonly string[],
  },
  sortedTroves: {
    version: 1,
    hashes: [
      "4d6001bd5ac030d6311d28c827801fb4767c6f044e0c4a43f155e0f443aa508b",
    ] as readonly string[],
  },
  priceFeed: {
    versions: [1] as readonly number[],
    hashes: [
      "13d1947ccc1e4c039545e637075d26d2e486ec4081e1a7e66a72d4f8600cade0",
    ] as readonly string[],
  },
  activePool: {
    hashes: [
      "d938e18b82683c3ffaa123c441fb4993ef7b55d038188d076bfe3dfd02736bb8",
    ] as readonly string[],
  },
  defaultPool: {
    hashes: [
      "3a822ae37da3ce44b947da2ce9e15713e7d9ba1d999094580c921d2a84897b48",
    ] as readonly string[],
  },
  collateralSurplusPool: {
    hashes: [
      "172187212d8743eed743f37fb0a4312c01bb8aa612bb90070189e5aac73a1a72",
    ] as readonly string[],
  },
  stabilityPool: {
    hashes: [
      "c01e9e480f01d393b7119fff84d95463255fe2e9360c1bf11590c4d00dbbfafe",
    ] as readonly string[],
  },
  borrowerOperations: {
    hashes: [
      "20f6d1ea9273168d760fc112c6c00c85e9b9a9d66b2a969d3b8f5d3e84f7eafe",
    ] as readonly string[],
  },
  collateralRegistry: {
    hashes: [
      "9606f200d3fc7ab9777e3050c305d11b32c1c58bfdb04251284b07df7c857a97",
    ] as readonly string[],
  },
  starUsdController: {
    hashes: [
      "3718ac384d574427169f46b1200c0671904d47bdae597ce4dbca9307836efa6b",
    ] as readonly string[],
  },
  troveNft: {
    hashes: [
      "07f8bb353d13dff5322e11949736c7ace3ae87292d4c49f334985a7f17a39c88",
    ] as readonly string[],
  },
} as const;

export const MAINNET_COLLATERAL_REGISTRY_VERSION = 1;

export type ContractAbi = "reflector" | "mainnet-v1";
type SupportedContractSet = {
  sourceCommits: readonly string[];
  branchManager: { version: number; hashes: readonly string[] };
  troveManager: { version: number; hashes: readonly string[] };
  sortedTroves: { version: number; hashes: readonly string[] };
  priceFeed: { versions: readonly number[]; hashes: readonly string[] };
  activePool: { hashes: readonly string[] };
  defaultPool: { hashes: readonly string[] };
  collateralSurplusPool: { hashes: readonly string[] };
  stabilityPool: { hashes: readonly string[] };
  borrowerOperations: { hashes: readonly string[] };
  collateralRegistry: { hashes: readonly string[] };
  starUsdController: { hashes: readonly string[] };
  troveNft: { hashes: readonly string[] };
};

export type ContractProfile = {
  abi: ContractAbi;
  contracts: SupportedContractSet;
};

/** Select only reviewed deployments; unknown and retired source commits fail closed. */
export function contractProfile(sourceCommit: string | null): ContractProfile {
  if (sourceCommit !== null && MAINNET_CONTRACTS.sourceCommits.includes(sourceCommit)) {
    return { abi: "mainnet-v1", contracts: MAINNET_CONTRACTS };
  }
  if (sourceCommit !== null && SUPPORTED_CONTRACTS.sourceCommits.includes(sourceCommit)) {
    return { abi: "reflector", contracts: SUPPORTED_CONTRACTS };
  }
  throw new Error(`unsupported Lucent source commit ${sourceCommit ?? "missing"}`);
}

/** localBuild is accepted by the loader only on loopback Standalone networks. */
export function branchContractProfile(branch: NormalizedBranch): ContractProfile {
  if (!branch.localBuild) return contractProfile(branch.sourceCommit);
  if (!branch.sourceCommit) throw new Error("local build has no source commit");
  const contracts: SupportedContractSet = {
    ...MAINNET_CONTRACTS,
    sourceCommits: [branch.sourceCommit],
  };
  for (const key of CONTRACT_KEYS) {
    const hash = branch.artifactHashes[key];
    if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`local build omits ${key} hash`);
    Object.assign(contracts, { [key]: { ...contracts[key], hashes: [hash] } });
  }
  return { abi: "mainnet-v1", contracts };
}

export const CONTRACT_NAMES = {
  branchManager: "BranchManager",
  troveManager: "TroveManager",
  sortedTroves: "SortedTroves",
  priceFeed: "price feed",
  activePool: "ActivePool",
  defaultPool: "DefaultPool",
  collateralSurplusPool: "CollateralSurplusPool",
  stabilityPool: "StabilityPool",
  borrowerOperations: "BorrowerOperations",
  collateralRegistry: "CollateralRegistry",
  starUsdController: "StarUsdController",
  troveNft: "TroveNft",
} as const;
export const CONTRACT_KEYS = Object.keys(CONTRACT_NAMES) as Array<keyof typeof CONTRACT_NAMES>;
export const SUPPORTED_ARTIFACT_HASHES = artifactHashes(SUPPORTED_CONTRACTS);

export function artifactHashes(
  contracts: SupportedContractSet,
): Record<keyof typeof CONTRACT_NAMES, readonly string[]> {
  return Object.fromEntries(CONTRACT_KEYS.map((key) => [key, contracts[key].hashes])) as Record<
    keyof typeof CONTRACT_NAMES,
    readonly string[]
  >;
}
