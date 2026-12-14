export type ContractFingerprints = Partial<
  Record<
    | "branchManager"
    | "troveManager"
    | "sortedTroves"
    | "priceFeed"
    | "activePool"
    | "defaultPool"
    | "collateralSurplusPool"
    | "stabilityPool"
    | "borrowerOperations"
    | "collateralRegistry"
    | "starUsdController"
    | "troveNft"
    | "troveNftRenderer"
    | "branchRegistrationCoordinator",
    string
  >
>;

export type BranchContracts = {
  branchManager: string;
  troveManager: string;
  sortedTroves: string;
  priceFeed: string;
  activePool: string;
  defaultPool: string;
  collateralSurplusPool: string;
  stabilityPool: string;
  borrowerOperations: string;
  collateralRegistry: string;
  starUsdController: string;
  troveNft: string;
  /** On-chain metadata renderer; absent from deployments recorded before it. */
  troveNftRenderer?: string;
};

export type NormalizedBranch = {
  id: string;
  name: string;
  collateralSymbol: string;
  collateralSac: string;
  collateralDecimals: number;
  debtDecimals: number;
  contracts: BranchContracts;
  artifactHashes: ContractFingerprints;
  sourceCommit: string | null;
  /** Current-checkout build, restricted to a loopback Standalone network by the loader. */
  localBuild?: boolean;
  initialEventLedger: bigint | null;
  initialEventCursor?: string | null;
  maxLiquidationBatch: number;
};

export type NormalizedAsset = {
  sac: string;
  code: string | null;
  issuer: string | null;
  decimals: number;
};

export type NormalizedDeployment = {
  schemaVersion: number;
  environment: "local" | "testnet" | "mainnet";
  manifestPath: string;
  manifestFingerprint: string;
  sourceCommit: string | null;
  /** Current-checkout build, restricted to a loopback Standalone network by the loader. */
  localBuild?: boolean;
  networkName: string;
  networkPassphrase: string;
  rpcUrls: string[];
  submitRpcUrl: string;
  horizonUrl: string | null;
  collateralRegistry: string;
  branchRegistrationCoordinator?: string | null;
  branchRegistrationCoordinatorWasmHash?: string | null;
  nativeXlmSac: string;
  starUsd: NormalizedAsset;
  branches: NormalizedBranch[];
};
