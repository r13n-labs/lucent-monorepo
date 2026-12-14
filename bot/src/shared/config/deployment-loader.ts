import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Asset, StrKey } from "@stellar/stellar-sdk";

import { validateRpcEndpoints, validateRpcUrl } from "../stellar/rpc-url.js";
import type {
  BranchContracts,
  ContractFingerprints,
  NormalizedBranch,
  NormalizedDeployment,
} from "./deployment-types.js";

type JsonRecord = Record<string, unknown>;

function record(value: unknown, field: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as JsonRecord;
}

function optionalRecord(value: unknown): JsonRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as JsonRecord;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requiredString(value, field);
}

function contractAddress(contracts: JsonRecord, key: string): string {
  const value = contracts[key];
  const address =
    typeof value === "string"
      ? value
      : requiredString(record(value, `contracts.${key}`).address, `contracts.${key}.address`);
  if (!StrKey.isValidContract(address)) {
    throw new Error(`contracts.${key} is not a valid Stellar contract address`);
  }
  return address;
}

function optionalContractAddress(contracts: JsonRecord, key: string): string | null {
  if (contracts[key] === undefined || contracts[key] === null) return null;
  return contractAddress(contracts, key);
}

function artifactHash(raw: JsonRecord, key: string): string | undefined {
  const artifacts = optionalRecord(raw.artifacts);
  const direct = artifacts?.[key];
  if (typeof direct === "string") return direct.toLowerCase();
  const contract = optionalRecord(record(raw.contracts, "contracts")[key]);
  const nested = contract?.wasm_hash;
  return typeof nested === "string" ? nested.toLowerCase() : undefined;
}

function assertHash(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${field} must be a lowercase 32-byte hex digest`);
  }
  return value;
}

function normalizeContracts(raw: JsonRecord, schemaVersion: number): BranchContracts {
  const contracts = record(raw.contracts, "contracts");
  const configuration = optionalRecord(raw.configuration);
  const managerRoles = optionalRecord(configuration?.branch_manager_roles);

  const sortedTroves =
    contracts.sorted_troves !== undefined
      ? contractAddress(contracts, "sorted_troves")
      : requiredString(
          managerRoles?.sorted_troves,
          "configuration.branch_manager_roles.sorted_troves",
        );
  const priceFeedKey = contracts.xlm_usd_test_oracle
    ? "xlm_usd_test_oracle"
    : contracts.xlm_usd_price_feed
      ? "xlm_usd_price_feed"
      : null;
  const priceFeed = priceFeedKey
    ? contractAddress(contracts, priceFeedKey)
    : requiredString(
        managerRoles?.price_feed ?? managerRoles?.price_oracle, // Legacy deployment field.
        "configuration.branch_manager_roles.price_feed",
      );

  if (!StrKey.isValidContract(sortedTroves) || !StrKey.isValidContract(priceFeed)) {
    throw new Error(
      `deployment schema ${schemaVersion} contains an invalid branch component address`,
    );
  }

  const normalized: BranchContracts = {
    branchManager: contractAddress(contracts, "branch_manager"),
    troveManager: contractAddress(contracts, "trove_manager"),
    sortedTroves,
    priceFeed,
    activePool: contractAddress(contracts, "active_pool"),
    defaultPool: contractAddress(contracts, "default_pool"),
    collateralSurplusPool: contractAddress(contracts, "coll_surplus_pool"),
    stabilityPool: contractAddress(contracts, "stability_pool"),
    borrowerOperations: contractAddress(contracts, "borrower_operations"),
    collateralRegistry: contractAddress(contracts, "collateral_registry"),
    starUsdController: contractAddress(contracts, "star_usd_controller"),
    troveNft: contractAddress(contracts, "trove_nft"),
  };
  if (contracts.trove_nft_renderer !== undefined) {
    normalized.troveNftRenderer = contractAddress(contracts, "trove_nft_renderer");
  }
  return normalized;
}

function normalizeArtifacts(raw: JsonRecord): ContractFingerprints {
  const contracts = record(raw.contracts, "contracts");
  const priceFeedKey = contracts.xlm_usd_test_oracle
    ? "xlm_usd_test_oracle"
    : contracts.xlm_usd_price_feed
      ? "xlm_usd_price_feed"
      : null;

  const normalized: ContractFingerprints = {};
  const add = (target: keyof ContractFingerprints, source: string, field: string): void => {
    const hash = assertHash(artifactHash(raw, source), field);
    if (hash) normalized[target] = hash;
  };
  add("branchManager", "branch_manager", "artifacts.branch_manager");
  add("troveManager", "trove_manager", "artifacts.trove_manager");
  add("sortedTroves", "sorted_troves", "artifacts.sorted_troves");
  if (priceFeedKey) add("priceFeed", priceFeedKey, `artifacts.${priceFeedKey}`);
  add("activePool", "active_pool", "artifacts.active_pool");
  add("defaultPool", "default_pool", "artifacts.default_pool");
  add("collateralSurplusPool", "coll_surplus_pool", "artifacts.coll_surplus_pool");
  add("stabilityPool", "stability_pool", "artifacts.stability_pool");
  add("borrowerOperations", "borrower_operations", "artifacts.borrower_operations");
  add("collateralRegistry", "collateral_registry", "artifacts.collateral_registry");
  add("starUsdController", "star_usd_controller", "artifacts.star_usd_controller");
  add("troveNft", "trove_nft", "artifacts.trove_nft");
  add("troveNftRenderer", "trove_nft_renderer", "artifacts.trove_nft_renderer");
  add(
    "branchRegistrationCoordinator",
    "branch_registration_coordinator",
    "artifacts.branch_registration_coordinator",
  );
  return normalized;
}

function normalizeBranch(
  raw: JsonRecord,
  schemaVersion: number,
  sourceCommit: string | null,
): NormalizedBranch {
  const assets = record(raw.assets, "assets");
  const contracts = normalizeContracts(raw, schemaVersion);
  const localNativeSac = assets.native_xlm_sac;
  const testnetBranch = optionalRecord(raw.branch);
  const collateralSac = requiredString(
    testnetBranch?.token ?? localNativeSac,
    testnetBranch ? "branch.token" : "assets.native_xlm_sac",
  );

  if (!StrKey.isValidContract(collateralSac)) {
    throw new Error("collateral SAC is not a valid Stellar contract address");
  }
  const rawInitialLedger = testnetBranch?.initial_event_ledger ?? raw.initial_event_ledger;
  let initialEventLedger: bigint | null = null;
  if (rawInitialLedger !== undefined && rawInitialLedger !== null) {
    try {
      initialEventLedger = BigInt(rawInitialLedger as string | number | bigint);
    } catch {
      throw new Error("initial_event_ledger must be a non-negative integer");
    }
    if (initialEventLedger < 0n || initialEventLedger > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("initial_event_ledger must be a non-negative safe integer");
    }
  }
  const rawInitialCursor = testnetBranch?.initial_event_cursor ?? raw.initial_event_cursor;
  if (
    rawInitialCursor !== undefined &&
    (typeof rawInitialCursor !== "string" || rawInitialCursor.trim() === "")
  ) {
    throw new Error("initial_event_cursor must be a non-empty string");
  }

  return {
    id: "xlm",
    name: "Lucent XLM",
    collateralSymbol: "XLM",
    collateralSac,
    collateralDecimals: 7,
    debtDecimals: 7,
    contracts,
    artifactHashes: normalizeArtifacts(raw),
    sourceCommit,
    initialEventLedger,
    initialEventCursor: rawInitialCursor ?? null,
    maxLiquidationBatch: 6,
  };
}

export type DeploymentOverrides = {
  environment: "local" | "testnet" | "mainnet";
  rpcUrls: string[];
  submitRpcUrl: string | null;
  networkPassphrase: string | null;
  horizonUrl: string | null;
};

export function loadDeploymentManifest(
  manifestPath: string,
  overrides: DeploymentOverrides,
): NormalizedDeployment {
  const absolutePath = resolve(manifestPath);
  const source = readFileSync(absolutePath, "utf8");
  const raw = record(JSON.parse(source) as unknown, "deployment");
  const schemaVersion = Number(raw.schema_version);
  if (![1, 10, 12, 13, 14].includes(schemaVersion)) {
    throw new Error(`unsupported Lucent deployment schema_version: ${raw.schema_version}`);
  }

  const localNetwork = optionalRecord(raw.network);
  const manifestNetworkName =
    typeof raw.network === "string"
      ? raw.network
      : requiredString(localNetwork?.name, "network.name");
  const expectedNetwork =
    overrides.environment === "local"
      ? /local|standalone/i
      : overrides.environment === "testnet"
        ? /testnet/i
        : /mainnet|public/i;
  if (!expectedNetwork.test(manifestNetworkName)) {
    throw new Error(
      `LUCENT_ENV=${overrides.environment} does not match manifest network ${manifestNetworkName}`,
    );
  }
  const manifestRpc = typeof localNetwork?.rpc_url === "string" ? localNetwork.rpc_url : null;
  const rpcUrls =
    overrides.rpcUrls.length > 0 ? overrides.rpcUrls : manifestRpc ? [manifestRpc] : [];
  if (rpcUrls.length === 0) {
    throw new Error("at least one Lucent RPC URL is required");
  }
  const primaryRpcUrl = rpcUrls[0];
  if (!primaryRpcUrl) throw new Error("at least one Lucent RPC URL is required");
  const validateUrl = (value: string, field: string): void => {
    validateRpcUrl(value, field, overrides.environment !== "local");
  };
  validateRpcEndpoints(rpcUrls, "LUCENT_RPC_URLS", overrides.environment !== "local");

  const manifestPassphrase =
    typeof localNetwork?.passphrase === "string" ? localNetwork.passphrase : null;
  const networkPassphrase = overrides.networkPassphrase ?? manifestPassphrase;
  if (!networkPassphrase) {
    throw new Error("LUCENT_NETWORK_PASSPHRASE is required for this deployment manifest");
  }
  const knownPassphrase =
    overrides.environment === "testnet"
      ? "Test SDF Network ; September 2015"
      : overrides.environment === "mainnet"
        ? "Public Global Stellar Network ; September 2015"
        : manifestPassphrase;
  if (knownPassphrase && networkPassphrase !== knownPassphrase) {
    throw new Error(`network passphrase does not match ${overrides.environment}`);
  }

  const manifestHorizon =
    typeof localNetwork?.horizon_url === "string" ? localNetwork.horizon_url : null;
  const horizonUrl = overrides.horizonUrl ?? manifestHorizon;
  if (horizonUrl) validateUrl(horizonUrl, "LUCENT_HORIZON_URL");
  const sourceRecord = optionalRecord(raw.source);
  const sourceCommit =
    typeof sourceRecord?.git_commit === "string" ? sourceRecord.git_commit : null;
  const submitRpcUrl = overrides.submitRpcUrl ?? primaryRpcUrl;
  validateUrl(submitRpcUrl, "LUCENT_SUBMIT_RPC_URL");

  const localBuild = raw.local_build === true;
  if (raw.local_build !== undefined && !localBuild) {
    throw new Error("local_build must be true when present");
  }
  if (
    localBuild &&
    (overrides.environment !== "local" ||
      networkPassphrase !== "Standalone Network ; February 2017" ||
      !sourceCommit ||
      !/^[a-f0-9]{40}$/.test(sourceCommit) ||
      [...rpcUrls, submitRpcUrl, ...(horizonUrl ? [horizonUrl] : [])].some(
        (url) => !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname),
      ))
  ) {
    throw new Error("local_build requires a source commit and loopback Standalone network");
  }

  const assets = record(raw.assets, "assets");
  const nativeXlmSac = requiredString(assets.native_xlm_sac, "assets.native_xlm_sac");
  if (!StrKey.isValidContract(nativeXlmSac)) {
    throw new Error("assets.native_xlm_sac is not a valid Stellar contract address");
  }
  const starUsdRaw = record(assets.star_usd, "assets.star_usd");
  const starUsdSac = requiredString(starUsdRaw.sac, "assets.star_usd.sac");
  if (!StrKey.isValidContract(starUsdSac)) {
    throw new Error("assets.star_usd.sac is not a valid Stellar contract address");
  }
  const accounts = optionalRecord(raw.accounts);
  const starUsdCode = optionalString(starUsdRaw.code, "assets.star_usd.code");
  const canonicalIssuer = accounts?.star_usd_issuer;
  const useLegacyLocalIssuer =
    canonicalIssuer === undefined && schemaVersion === 1 && overrides.environment === "local";
  const issuerField = useLegacyLocalIssuer ? "accounts.issuer" : "accounts.star_usd_issuer";
  const starUsdIssuer = optionalString(
    useLegacyLocalIssuer ? accounts?.issuer : canonicalIssuer,
    issuerField,
  );
  if ((starUsdCode === null) !== (starUsdIssuer === null)) {
    throw new Error(`assets.star_usd.code and ${issuerField} must be provided together`);
  }
  if (starUsdIssuer && !StrKey.isValidEd25519PublicKey(starUsdIssuer)) {
    throw new Error(`${issuerField} is not a valid Stellar public key`);
  }
  if (
    starUsdCode &&
    starUsdIssuer &&
    new Asset(starUsdCode, starUsdIssuer).contractId(networkPassphrase) !== starUsdSac
  ) {
    throw new Error("starUSD code and issuer do not derive the configured SAC address");
  }

  const branch = normalizeBranch(raw, schemaVersion, sourceCommit);
  if (localBuild) branch.localBuild = true;
  const contracts = record(raw.contracts, "contracts");
  const branchRegistrationCoordinator = optionalContractAddress(
    contracts,
    "branch_registration_coordinator",
  );
  const branchRegistrationCoordinatorWasmHash =
    assertHash(
      artifactHash(raw, "branch_registration_coordinator"),
      "artifacts.branch_registration_coordinator",
    ) ?? null;

  return {
    schemaVersion,
    environment: overrides.environment,
    manifestPath: absolutePath,
    manifestFingerprint: createHash("sha256").update(source).digest("hex"),
    ...(localBuild ? { localBuild: true } : {}),
    sourceCommit,
    networkName: manifestNetworkName,
    networkPassphrase,
    rpcUrls,
    submitRpcUrl,
    horizonUrl,
    collateralRegistry: branch.contracts.collateralRegistry,
    branchRegistrationCoordinator,
    branchRegistrationCoordinatorWasmHash,
    nativeXlmSac,
    starUsd: {
      sac: starUsdSac,
      code: starUsdCode,
      issuer: starUsdIssuer,
      decimals: 7,
    },
    branches: [branch],
  };
}
