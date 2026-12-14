/**
 * Normalize a Lucent deployment manifest into the indexer address book.
 *
 * Two manifest shapes exist and neither is edited here:
 *   local   e2e/.local/deployment.json      schema_version 1,  contracts.<name> = "C..."
 *   testnet deployments/testnet-xlm.json    contracts.<name>.address = "C..."
 *
 * Only allowlisted public fields are copied, mirroring the discipline in
 * frontend/src/config/sanitize.ts: accounts, secrets and signers never reach
 * the generated file.
 *
 * Usage: tsx scripts/sync-deployment.ts <local|testnet|mainnet> [--start-ledger N]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, StrKey, scValToNative, xdr } from "@stellar/stellar-base";
import { addressBookFingerprint } from "../src/config/fingerprint";
import { contractVersionPolicy, expectedStorageVersions } from "../src/config/storage-layouts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const outPath = resolve(here, "../src/config/generated/addresses.json");

/** The 13 Lucent contracts, in the order the deployment manifests list them. */
const CONTRACT_KEYS = [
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

type Network = "local" | "testnet" | "mainnet";

const DEFAULTS: Record<Network, { manifest: string; rpc: string; horizon: string; passphrase: string }> = {
  local: {
    manifest: "e2e/.local/deployment.json",
    rpc: "http://localhost:8000/soroban/rpc",
    horizon: "http://localhost:8000",
    passphrase: "Standalone Network ; February 2017",
  },
  testnet: {
    manifest: "deployments/testnet-xlm.json",
    rpc: "https://soroban-testnet.stellar.org",
    horizon: "https://horizon-testnet.stellar.org",
    passphrase: "Test SDF Network ; September 2015",
  },
  mainnet: {
    manifest: "deployments/mainnet-xlm.json",
    rpc: "", horizon: "https://horizon.stellar.org",
    passphrase: "Public Global Stellar Network ; September 2015",
  },
};

function fail(detail: string): never {
  console.error(`error: ${detail}`);
  process.exit(1);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Accepts both manifest shapes: a bare string, or { address: "C..." }. */
function contractId(contracts: Record<string, unknown>, key: string): string {
  const raw = contracts[key];
  const value = typeof raw === "string" ? raw : isRecord(raw) ? raw.address : undefined;
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    fail(`contracts.${key} is not a contract ID (got ${JSON.stringify(raw)})`);
  }
  return value;
}

async function latestLedger(rpcUrl: string): Promise<number> {
  const res = await fetch(rpcUrl, {
    signal: AbortSignal.timeout(10_000),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
  });
  const json = (await res.json()) as { result?: { sequence?: number }; error?: { message?: string } };
  if (!res.ok || !Number.isSafeInteger(json.result?.sequence) || json.result!.sequence! < 1) {
    fail(`could not read latest ledger from ${rpcUrl}: ${json.error?.message ?? "no sequence"}`);
  }
  return json.result!.sequence!;
}

async function main(): Promise<void> {
  const network = (process.argv[2] ?? "local") as Network;
  if (network !== "local" && network !== "testnet" && network !== "mainnet") {
    fail(`network must be local, testnet or mainnet (got "${network}")`);
  }
  const defaults = DEFAULTS[network];

  const flagIndex = process.argv.indexOf("--start-ledger");
  const startLedgerFlag = flagIndex > -1 ? Number(process.argv[flagIndex + 1]) : undefined;

  const manifestPath = resolve(repoRoot, process.env.LUCENT_MANIFEST ?? defaults.manifest);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    fail(
      network === "local"
        ? `cannot read ${manifestPath}. Run e2e/scripts/bootstrap-local.sh first.`
        : `cannot read ${manifestPath}.`,
    );
  }
  if (!isRecord(raw)) fail("manifest is not an object");
  // Mainnet manifests name the network by Stellar's term, "public".
  const manifestNetworkName = raw.network === "public" ? "mainnet" : raw.network;
  if (typeof manifestNetworkName === "string" && manifestNetworkName !== network) fail("Manifest network does not match requested network");

  const contracts = isRecord(raw.contracts) ? raw.contracts : fail("manifest has no contracts object");
  const assets = isRecord(raw.assets) ? raw.assets : fail("manifest has no assets object");
  const starUsd = isRecord(assets.star_usd) ? assets.star_usd : fail("manifest has no assets.star_usd");
  const manifestNetwork = isRecord(raw.network) ? raw.network : {};

  const rpcUrl = process.env.LUCENT_RPC_URL ?? (manifestNetwork.rpc_url as string) ?? defaults.rpc;
  const horizonUrl =
    process.env.LUCENT_HORIZON_URL ?? (manifestNetwork.horizon_url as string) ?? defaults.horizon;
  const passphrase = (manifestNetwork.passphrase as string) ?? defaults.passphrase;
  if (!rpcUrl) fail("Set LUCENT_RPC_URL to your production RPC endpoint");
  const docker = process.argv.includes("--docker");
  if (docker && network !== "local") fail("--docker endpoint rewriting is local-only");
  const endpoint = (value: string, forContainer: boolean) => {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") fail("Endpoints must use HTTP(S)");
    if (network === "local") {
      if (forContainer && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.hostname = "host.docker.internal";
      if (!forContainer && url.hostname === "host.docker.internal") url.hostname = "localhost";
    }
    return url.toString();
  };
  const probeRpc = endpoint(rpcUrl, false), probeHorizon = endpoint(horizonUrl, false);
  const modeFlag = process.argv.indexOf("--history-mode");
  const historyMode = modeFlag < 0 ? "partialHistory" : process.argv[modeFlag + 1];
  if (historyMode !== "fullReplay" && historyMode !== "partialHistory") fail("Invalid --history-mode");
  if (startLedgerFlag !== undefined && (!Number.isSafeInteger(startLedgerFlag) || startLedgerFlag < 1)) fail("Invalid start ledger");
  const deploymentFlag = process.argv.indexOf("--deployment-ledger");
  const deploymentLedger = deploymentFlag < 0 ? undefined : Number(process.argv[deploymentFlag + 1]);
  if (deploymentLedger !== undefined && (!Number.isSafeInteger(deploymentLedger) || deploymentLedger < 1)) fail("Invalid deployment ledger");
  if (historyMode === "fullReplay" && (!Number.isSafeInteger(deploymentLedger) || deploymentLedger! < 1)) {
    fail("fullReplay requires a verified --deployment-ledger N at or before the first contract event");
  }
  if (network === "mainnet") {
    if (passphrase !== defaults.passphrase) fail("Mainnet passphrase mismatch");
    if (!contracts.xlm_usd_price_feed || contracts.xlm_usd_test_oracle) fail("Mainnet requires xlm_usd_price_feed and must not contain a test oracle");
  }
  if (contracts.xlm_usd_price_feed) {
    if (contracts.xlm_usd_test_oracle) fail("Manifest must contain exactly one mock oracle or production price feed");
    contracts.price_feed = contracts.xlm_usd_price_feed;
  }

  if (contracts.xlm_usd_test_oracle) contracts.price_feed = contracts.xlm_usd_test_oracle;

  // Local chains are short and complete: replay from genesis. Deployed networks
  // only retain ~7 days of events, so start at the current ledger and let the
  // bootstrap job seed present state (see src/chain/bootstrap.ts).
  const startBlock =
    startLedgerFlag ?? deploymentLedger ?? await latestLedger(probeRpc);
  if (historyMode === "fullReplay" && startBlock > deploymentLedger!) fail("Replay starts after deployment");
  const rpcCheck = async (method: string, params?: unknown) => {
    const response = await fetch(probeRpc, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as { result?: Record<string, unknown> };
    if (!response.ok || !result.result) fail(`RPC preflight failed: ${method}`);
    return result.result!;
  };
  const health = await rpcCheck("getHealth"), net = await rpcCheck("getNetwork");
  if (net.passphrase !== passphrase) fail("RPC network does not match deployment passphrase");
  if (health.status !== "healthy" || !Number.isSafeInteger(Number(health.oldestLedger)) ||
    !Number.isSafeInteger(Number(health.latestLedger))) fail("RPC health/retention unavailable");
  if (startBlock < Number(health.oldestLedger) || startBlock > Number(health.latestLedger)) fail("Start ledger is outside RPC retention");
  const horizonRoot = await fetch(probeHorizon, { signal: AbortSignal.timeout(10_000) });
  const horizonNetwork = await horizonRoot.json() as { network_passphrase?: string };
  if (!horizonRoot.ok || horizonNetwork.network_passphrase !== passphrase) fail("Horizon network does not match deployment passphrase");
  const horizonProbe = await fetch(`${probeHorizon.replace(/\/$/, "")}/ledgers/${startBlock}`, { signal: AbortSignal.timeout(10_000) });
  if (!horizonProbe.ok) fail("Start ledger is unavailable from Horizon");

  // Verify deployed executable identities before publishing an address book.
  // Mainnet requires hashes; local manifests may omit them but instances must
  // still exist. This performs reads only and never restores archived storage.
  const keys = CONTRACT_KEYS.map(role => {
    const address = contractId(contracts, role);
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(address).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })).toXDR("base64");
  });
  const entriesResult = await rpcCheck("getLedgerEntries", { keys });
  if (!Array.isArray(entriesResult.entries)) fail("Contract instance preflight returned no entries");
  const observedVersions: Record<string, unknown> = {};
  for (let i = 0; i < CONTRACT_KEYS.length; i++) {
    const role = CONTRACT_KEYS[i];
    const entry = entriesResult.entries.find((e: { key?: string }) => e.key === keys[i]);
    if (!entry || typeof entry.xdr !== "string") fail(`Missing or archived instance: ${role}`);
    const instance = xdr.LedgerEntryData.fromXDR(entry.xdr, "base64").contractData().val().instance();
    for (const item of instance.storage() ?? []) {
      // A unit enum variant encodes as [Symbol]; accept a bare symbol too.
      const key = scValToNative(item.key()) as unknown;
      if ((Array.isArray(key) ? key.length === 1 && key[0] : key) === "StorageVersion") {
        observedVersions[role] = scValToNative(item.val());
      }
    }
    const executable = instance.executable();
    const definition = contracts[role];
    const expected = isRecord(definition) ? definition.wasm_hash : undefined;
    if (network === "mainnet" && typeof expected !== "string") fail(`Mainnet requires verified wasm_hash for ${role}`);
    if (expected !== undefined && (typeof expected !== "string" || !/^[0-9a-f]{64}$/i.test(expected) ||
      executable.switch().name !== "contractExecutableWasm" || executable.wasmHash().toString("hex") !== expected.toLowerCase())) {
      fail(`Deployed Wasm does not match manifest: ${role}`);
    }
  }

  // Pin the storage layout this deployment uses. The indexer refuses any other
  // version, so a later storage migration stops it instead of being misread.
  const storageVersions = expectedStorageVersions(contractVersionPolicy(network, raw), observedVersions);
  if (typeof storageVersions === "string") fail(storageVersions);

  const addressBook = {
    network,
    passphrase,
    rpcUrl: docker ? endpoint(rpcUrl, true) : rpcUrl,
    horizonUrl: docker ? endpoint(horizonUrl, true) : horizonUrl,
    startBlock,
    historyMode,
    assets: {
      nativeXlmSac: contractId(assets as Record<string, unknown>, "native_xlm_sac"),
      starUsdSac: contractId(starUsd, "sac"),
      starUsdCode: typeof starUsd.code === "string" ? starUsd.code : "starUSD",
    },
    contracts: Object.fromEntries(
      CONTRACT_KEYS.map((key) => [key, contractId(contracts, key)]),
    ) as Record<(typeof CONTRACT_KEYS)[number], string>,
    storageVersions,
    riskParameters: isRecord(raw.risk_parameters)
      ? (Object.fromEntries(
          Object.entries(raw.risk_parameters).map(([k, v]) => [k, String(v)]),
        ) as Record<string, string>)
      : {},
  };

  const serialized = JSON.stringify(addressBook, null, 2);
  const guard = serialized.toLowerCase();
  for (const banned of ["secret", "signer", "accounts"]) {
    if (guard.includes(banned)) fail(`refusing to write address book containing "${banned}"`);
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    `${JSON.stringify(
      { ...addressBook, fingerprint: addressBookFingerprint(addressBook) },
      null,
      2,
    )}\n`,
  );

  console.log(`wrote ${outPath}`);
  console.log(`  network    ${network} (${passphrase})`);
  console.log(`  rpc        ${new URL(rpcUrl).origin}`);
  console.log(`  horizon    ${new URL(horizonUrl).origin}`);
  console.log(`  startBlock ${startBlock}`);
  console.log(`  contracts  ${CONTRACT_KEYS.length} + 2 SACs`);
  console.log(`  storage    ${JSON.stringify(storageVersions)}`);
}

void main();
