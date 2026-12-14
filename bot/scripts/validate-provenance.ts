import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import { SUPPORTED_CONTRACTS } from "../src/shared/stellar/supported-contracts.js";

const root = resolve(import.meta.dirname, "..");
const readJson = (path: string) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const failures: string[] = [];
const requireEqual = (actual: unknown, expected: unknown, label: string) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, received ${actual}`);
};
const requireContains = (source: string, value: string, label: string) => {
  if (!source.includes(value)) failures.push(`${label}: missing ${value}`);
};

const pins = readJson("config/stack-pins.json");
const testnetDeployment = readJson("config/testnet-xlm.json");
const packageJson = readJson("package.json");
const provenance = readJson("src/shared/stellar/generated/provenance.json");
const dockerfile = readFileSync(resolve(root, "Dockerfile"), "utf8");
const quickstartOverride = readFileSync(
  resolve(root, "deploy/quickstart.testnet-limits.override.yml"),
  "utf8",
);
const compatibility = readFileSync(
  resolve(root, "src/shared/stellar/supported-contracts.ts"),
  "utf8",
);

// Three different SDK versions are recorded, and they legitimately differ:
//   - the SDK the bot runs (stack-pins `stellar_sdk`, provenance `stellar_sdk_runtime`), verified
//     below against the bot's own package.json, package-lock.json and installed package;
//   - the SDK range declared by the generated binding manifests (provenance
//     `binding_manifest_sdk_range`). The Stellar CLI template writes it; it is not the runtime
//     version, the bindings import whichever SDK the bot installs;
//   - the SDK the Lucent e2e harness resolves (provenance `e2e_stellar_sdk`), checked only when a
//     Lucent checkout is supplied. The harness is a separate package and is not upgraded with the bot.
requireEqual(packageJson.dependencies["@stellar/stellar-sdk"], pins.stellar_sdk, "runtime SDK pin");
const botLock = readJson("package-lock.json");
requireEqual(
  botLock.packages?.[""]?.dependencies?.["@stellar/stellar-sdk"],
  pins.stellar_sdk,
  "bot lockfile SDK specifier",
);
requireEqual(
  botLock.packages?.["node_modules/@stellar/stellar-sdk"]?.version,
  pins.stellar_sdk,
  "bot lockfile SDK resolution",
);
const installedSdk = resolve(root, "node_modules/@stellar/stellar-sdk/package.json");
if (existsSync(installedSdk)) {
  requireEqual(
    readJson("node_modules/@stellar/stellar-sdk/package.json").version,
    pins.stellar_sdk,
    "installed SDK version",
  );
} else {
  process.stderr.write("note: node_modules is not installed; installed SDK version not checked\n");
}
requireEqual(provenance.stellar_sdk_runtime, pins.stellar_sdk, "binding SDK runtime provenance");
const generatedRoot = resolve(root, "src/shared/stellar/generated");
for (const entry of readdirSync(generatedRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const hash = pins.bindings_artifacts?.[entry.name];
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
    failures.push(`missing or invalid binding artifact pin for ${entry.name}`);
  }
  requireEqual(provenance.artifacts?.[entry.name], hash, `generated binding ${entry.name} hash`);
  requireEqual(
    readJson(`src/shared/stellar/generated/${entry.name}/package.json`).dependencies?.[
      "@stellar/stellar-sdk"
    ],
    provenance.binding_manifest_sdk_range,
    `${entry.name} binding manifest SDK range`,
  );
}
requireEqual(provenance.stellar_cli, pins.stellar_cli, "binding CLI provenance");
requireEqual(
  provenance.lucent_source_commit,
  pins.bindings_source_commit,
  "binding Lucent source provenance",
);
requireContains(dockerfile, pins.node.image, "Dockerfile Node image pin");
requireContains(quickstartOverride, pins.quickstart, "Quickstart image pin");
requireContains(compatibility, pins.lucent_source_commit, "compatibility source allowlist");
requireEqual(
  testnetDeployment.source?.git_commit,
  pins.lucent_source_commit,
  "bundled testnet source commit",
);
const roles = {
  collateral_registry: "collateralRegistry",
  branch_manager: "branchManager",
  trove_manager: "troveManager",
  sorted_troves: "sortedTroves",
  xlm_usd_price_feed: "priceFeed",
  active_pool: "activePool",
  default_pool: "defaultPool",
  coll_surplus_pool: "collateralSurplusPool",
  stability_pool: "stabilityPool",
  borrower_operations: "borrowerOperations",
  star_usd_controller: "starUsdController",
  trove_nft: "troveNft",
} as const;
const testnetArtifacts = Object.fromEntries(
  Object.entries(roles).map(([artifact, role]) => [artifact, SUPPORTED_CONTRACTS[role].hashes[0]]),
);
for (const [artifact, hash] of Object.entries(testnetArtifacts)) {
  requireEqual(
    testnetDeployment.contracts?.[artifact]?.wasm_hash,
    hash,
    `bundled testnet ${artifact} hash`,
  );
}

const lucentRoot = process.env.LUCENT_REPO_PATH;
let testnetHashesVerified = false;
if (lucentRoot) {
  const deployment = JSON.parse(
    readFileSync(resolve(lucentRoot, "deployments/testnet-xlm.json"), "utf8"),
  );
  const lucentLock = JSON.parse(readFileSync(resolve(lucentRoot, "e2e/package-lock.json"), "utf8"));
  requireEqual(
    lucentLock.packages?.["node_modules/@stellar/stellar-sdk"]?.version,
    provenance.e2e_stellar_sdk,
    "Lucent E2E SDK resolution",
  );
  // Public deployment pins are separate from the historical provenance of common bindings.
  // A different source may be inspected diagnostically, but never counts as verified.
  const deploymentCommit: unknown = deployment.source?.git_commit;
  if (deploymentCommit === pins.lucent_source_commit) {
    for (const [artifact, hash] of Object.entries(testnetArtifacts)) {
      requireEqual(deployment.artifacts?.[artifact], hash, `testnet ${artifact} hash`);
    }
    testnetHashesVerified = true;
  } else if (process.env.LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES === "1") {
    process.stderr.write(
      `WARNING: testnet artifact hashes in ${lucentRoot} were NOT verified: its deployment source commit is ${deploymentCommit ?? "missing"}, the pinned commit is ${pins.lucent_source_commit} (LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES=1)\n`,
    );
  } else {
    failures.push(
      `Lucent testnet deployment source commit: expected ${pins.lucent_source_commit}, received ${deploymentCommit ?? "missing"}; testnet artifact hashes cannot be verified (set LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES=1 only for an informational run that does not verify them)`,
    );
  }
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
} else if (lucentRoot && !testnetHashesVerified) {
  process.stdout.write(
    "stack pins verified; testnet artifact hashes NOT verified (informational run, not a pass)\n",
  );
} else {
  process.stdout.write("stack pins and generated-binding provenance verified\n");
}
