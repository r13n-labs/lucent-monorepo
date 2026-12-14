import { createHash } from "node:crypto";

import {
  BOOTSTRAP_COMMAND,
  MAINNET_NETWORK,
  MAINNET_SYNC_COMMAND,
  TESTNET_NETWORK,
  TESTNET_SYNC_COMMAND,
} from "./constants.ts";
import type { SanitizedDeployment } from "./types.ts";

export { BOOTSTRAP_COMMAND };

/** Bind only endpoint metadata after verifying the same deployed contracts. */
export function attachIndexer(config: SanitizedDeployment, urlString: string, book: unknown,
  options: { allowLoopback?: boolean } = {}): SanitizedDeployment {
  const url = new URL(urlString);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const allowLoopback = (config.flags.local_network || options.allowLoopback) && loopback;
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(allowLoopback && url.protocol === "http:"))) {
    throw new Error("Indexer URL must be public HTTPS (HTTP loopback is allowed locally), without credentials or query parameters");
  }
  if (!isRecord(book) || book.network !== config.network.name || book.passphrase !== config.network.passphrase ||
      !isRecord(book.assets) || book.assets.nativeXlmSac !== config.assets.native_xlm_sac ||
      book.assets.starUsdSac !== config.assets.star_usd.sac || !isRecord(book.contracts) ||
      typeof book.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(book.fingerprint)) {
    throw new Error("Indexer address book does not match frontend deployment");
  }
  for (const [key, value] of Object.entries(config.contracts)) {
    if (book.contracts[key] !== value) throw new Error(`Indexer contract mismatch: ${key}`);
  }
  return withIndexer(config, { url: url.toString(), fingerprint: book.fingerprint });
}

/**
 * Re-attach an already-validated indexer binding and refingerprint.
 *
 * `npm run build:app` regenerates this config from deployments/testnet-xlm.json
 * so the contracts can never drift, but the indexer address book it was
 * validated against is gitignored and absent in CI. Without this, every
 * production build would silently drop the indexer and ship a frontend that
 * cannot discover vaults. The value being carried forward was validated by
 * attachIndexer when it was first written.
 */
export function withIndexer(
  config: SanitizedDeployment,
  indexer: { url: string; fingerprint: string },
): SanitizedDeployment {
  const { fingerprint: _fingerprint, ...payload } = config;
  const next = { ...payload, indexer };
  return { ...next, fingerprint: fingerprintOf(next) };
}

const REQUIRED_CONTRACTS = [
  "collateral_registry",
  "star_usd_controller",
  "price_feed",
  "active_pool",
  "default_pool",
  "coll_surplus_pool",
  "stability_pool",
  "trove_manager",
  "sorted_troves",
  "borrower_operations",
  "trove_nft",
  "branch_manager",
  "branch_registration_coordinator",
] as const;

// Each manifest flavour fails with the command that regenerates it.
type Fail = (detail: string) => never;

function failWith(label: string, remedy: string): Fail {
  return (detail: string) => {
    throw new Error(`${label} is missing or invalid. Run: ${remedy} (${detail})`);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(
  fail: Fail,
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${label} must be a non-empty string`);
  }
  return value as string;
}

function requiredUrl(
  fail: Fail,
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = requiredString(fail, obj, key, label);
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      fail(`${label} must be an http(s) URL`);
    }
  } catch {
    fail(`${label} must be a valid URL`);
  }
  return value;
}

function assertContractId(fail: Fail, value: string, label: string): string {
  if (!value.startsWith("C") || value.length < 56) {
    fail(`${label} is not a contract ID`);
  }
  return value;
}

function requiredContractId(
  fail: Fail,
  obj: Record<string, unknown>,
  key: string,
): string {
  return assertContractId(
    fail,
    requiredString(fail, obj, key, `contracts.${key}`),
    `contracts.${key}`,
  );
}

function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower === "accounts" ||
    lower === "signer" ||
    lower === "secret" ||
    lower.endsWith(".secret") ||
    lower.includes("secret")
  );
}

function assertNoSecrets(fail: Fail, value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecrets(fail, item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKeyName(key)) {
      fail(`refused to copy secret field ${path}.${key}`);
    }
    assertNoSecrets(fail, child, `${path}.${key}`);
  }
}

function riskParameters(fail: Fail, raw: unknown): Record<string, string> {
  if (!isRecord(raw)) {
    fail("risk_parameters must be an object");
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isSecretKeyName(key)) {
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        fail(`risk_parameters.${key} is not finite`);
      }
      out[key] = BigInt(value).toString(10);
      continue;
    }
    if (typeof value === "string" && value.trim() !== "") {
      try {
        out[key] = BigInt(value).toString(10);
      } catch {
        fail(`risk_parameters.${key} is not an integer`);
      }
      continue;
    }
    fail(`risk_parameters.${key} must be an integer`);
  }
  return out;
}

function fingerprintOf(payload: Omit<SanitizedDeployment, "fingerprint">): string {
  const json = JSON.stringify(payload);
  return createHash("sha256").update(json).digest("hex");
}

function sanitizedAssets(fail: Fail, raw: Record<string, unknown>) {
  if (!isRecord(raw.assets)) {
    fail("assets is missing");
  }
  const assets = raw.assets as Record<string, unknown>;
  if (!isRecord(assets.star_usd)) {
    fail("assets.star_usd is missing");
  }
  const starUsd = assets.star_usd as Record<string, unknown>;
  return {
    native_xlm_sac: assertContractId(
      fail,
      requiredString(fail, assets, "native_xlm_sac", "assets.native_xlm_sac"),
      "assets.native_xlm_sac",
    ),
    star_usd: {
      code: requiredString(fail, starUsd, "code", "assets.star_usd.code"),
      classic_asset: requiredString(
        fail,
        starUsd,
        "classic_asset",
        "assets.star_usd.classic_asset",
      ),
      sac: assertContractId(
        fail,
        requiredString(fail, starUsd, "sac", "assets.star_usd.sac"),
        "assets.star_usd.sac",
      ),
    },
  };
}

function sanitizedBootstrap(fail: Fail, raw: Record<string, unknown>) {
  if (!isRecord(raw.bootstrap)) {
    fail("bootstrap is missing");
  }
  const source = raw.bootstrap as Record<string, unknown>;
  const troveIdRaw = source.trove_id;
  const troveId =
    typeof troveIdRaw === "number"
      ? troveIdRaw
      : typeof troveIdRaw === "string"
        ? Number(troveIdRaw)
        : NaN;
  if (!Number.isInteger(troveId) || troveId < 1) {
    fail("bootstrap.trove_id must be a positive integer");
  }
  const bootstrap = {
    trove_id: troveId,
    collateral_base_units: String(source.collateral_base_units ?? ""),
    borrowed_base_units: String(source.borrowed_base_units ?? ""),
    annual_rate: String(source.annual_rate ?? ""),
  };
  for (const field of [
    "collateral_base_units",
    "borrowed_base_units",
    "annual_rate",
  ] as const) {
    if (bootstrap[field].trim() === "") {
      fail(`bootstrap.${field} must be a non-empty string`);
    }
    try {
      BigInt(bootstrap[field]);
    } catch {
      fail(`bootstrap.${field} is not an integer`);
    }
  }
  return bootstrap;
}

function finalize(
  fail: Fail,
  withoutFingerprint: Omit<SanitizedDeployment, "fingerprint">,
): SanitizedDeployment {
  assertNoSecrets(fail, withoutFingerprint, "sanitized");
  const sanitized: SanitizedDeployment = {
    ...withoutFingerprint,
    fingerprint: fingerprintOf(withoutFingerprint),
  };
  assertNoSecrets(fail, sanitized, "sanitized");
  return sanitized;
}

export function sanitizeLocalDeployment(raw: unknown): SanitizedDeployment {
  const fail = failWith("Local deployment manifest", BOOTSTRAP_COMMAND);
  if (!isRecord(raw)) {
    fail("manifest is not a JSON object");
  }
  const manifest = raw as Record<string, unknown>;
  if (manifest.schema_version !== 1) {
    fail("schema_version must be 1");
  }
  if (!isRecord(manifest.network)) {
    fail("network is missing");
  }
  const rawNetwork = manifest.network as Record<string, unknown>;
  const networkName = requiredString(fail, rawNetwork, "name", "network.name");
  if (networkName !== "local") {
    fail("network.name must be local");
  }
  const network = {
    name: networkName,
    passphrase: requiredString(fail, rawNetwork, "passphrase", "network.passphrase"),
    rpc_url: requiredUrl(fail, rawNetwork, "rpc_url", "network.rpc_url"),
    horizon_url: requiredUrl(fail, rawNetwork, "horizon_url", "network.horizon_url"),
    friendbot_url: requiredUrl(fail, rawNetwork, "friendbot_url", "network.friendbot_url"),
  };

  if (!isRecord(manifest.contracts)) {
    fail("contracts is missing");
  }
  const rawContracts = manifest.contracts as Record<string, unknown>;
  const contracts = {} as SanitizedDeployment["contracts"];
  for (const key of REQUIRED_CONTRACTS) {
    contracts[key] = requiredContractId(fail, rawContracts, key === "price_feed" ? "xlm_usd_test_oracle" : key);
  }

  return finalize(fail, {
    schema_version: 1 as const,
    network,
    assets: sanitizedAssets(fail, manifest),
    contracts,
    bootstrap: sanitizedBootstrap(fail, manifest),
    risk_parameters: riskParameters(fail, manifest.risk_parameters),
    flags: {
      local_network: true,
      mock_oracle: true,
    },
  });
}

// The published manifests (deployments/testnet-xlm.json, mainnet-xlm.json)
// nest each contract under `.address` and record the network as a bare
// string. Everything under `accounts` is dropped, as for local.
export function sanitizeTestnetDeployment(raw: unknown): SanitizedDeployment {
  return sanitizePublishedDeployment(raw, {
    fail: failWith("Testnet deployment manifest", TESTNET_SYNC_COMMAND),
    manifestNetwork: "testnet",
    network: TESTNET_NETWORK,
    productionFeedOnly: false,
  });
}

// Mainnet must run the production price feed: a test oracle is refused.
export function sanitizeMainnetDeployment(raw: unknown): SanitizedDeployment {
  return sanitizePublishedDeployment(raw, {
    fail: failWith("Mainnet deployment manifest", MAINNET_SYNC_COMMAND),
    manifestNetwork: "public",
    network: MAINNET_NETWORK,
    productionFeedOnly: true,
  });
}

function sanitizePublishedDeployment(raw: unknown, options: {
  fail: Fail;
  manifestNetwork: string;
  network: SanitizedDeployment["network"];
  productionFeedOnly: boolean;
}): SanitizedDeployment {
  const { fail } = options;
  if (!isRecord(raw)) {
    fail("manifest is not a JSON object");
  }
  const manifest = raw as Record<string, unknown>;
  if (manifest.network !== options.manifestNetwork) {
    fail(`network must be "${options.manifestNetwork}"`);
  }

  if (!isRecord(manifest.contracts)) {
    fail("contracts is missing");
  }
  const rawContracts = manifest.contracts as Record<string, unknown>;
  const hasMockOracle = Object.hasOwn(rawContracts, "xlm_usd_test_oracle");
  const hasProductionPriceFeed = Object.hasOwn(rawContracts, "xlm_usd_price_feed");
  if (hasMockOracle === hasProductionPriceFeed) {
    fail("contracts must contain exactly one mock oracle or production price feed");
  }
  if (options.productionFeedOnly && hasMockOracle) {
    fail("contracts must use the production price feed, not a test oracle");
  }
  const priceFeedKey = hasProductionPriceFeed ? "xlm_usd_price_feed" : "xlm_usd_test_oracle";
  const contracts = {} as SanitizedDeployment["contracts"];
  for (const key of REQUIRED_CONTRACTS) {
    // Both implementations fill the same normalized price-feed role.
    const manifestKey = key === "price_feed" ? priceFeedKey : key;
    const entry = rawContracts[manifestKey];
    if (!isRecord(entry)) {
      fail(`contracts.${manifestKey} is missing`);
    }
    contracts[key] = assertContractId(
      fail,
      requiredString(fail, entry as Record<string, unknown>, "address", `contracts.${manifestKey}.address`),
      `contracts.${manifestKey}.address`,
    );
  }

  return finalize(fail, {
    schema_version: 1 as const,
    network: { ...options.network },
    assets: sanitizedAssets(fail, manifest),
    contracts,
    bootstrap: sanitizedBootstrap(fail, manifest),
    risk_parameters: riskParameters(fail, manifest.risk_parameters),
    flags: {
      // Agent mode and other local-only affordances stay off on public networks.
      local_network: false,
      mock_oracle: hasMockOracle,
    },
  });
}
