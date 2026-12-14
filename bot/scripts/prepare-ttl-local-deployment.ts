import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

// Deployment and manifest files are operator-supplied JSON that is validated field by field below.
type JsonObject = Record<string, any>;

function option(name: string): string {
  const index = process.argv.indexOf(name);
  if (index === -1) throw new Error(`${name} is required`);
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function readJson(path: string, field: string): JsonObject {
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field} must be a JSON object`);
  }
  return value as JsonObject;
}

function requiredObject(value: unknown, field: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as JsonObject;
}

const deploymentPath = resolve(option("--deployment"));
const manifestPath = resolve(option("--manifest"));
const lucentRepo = resolve(option("--lucent-repo"));
const outputPath = resolve(option("--output"));
const initialLedgerText = option("--initial-ledger");
if (!/^[1-9][0-9]*$/.test(initialLedgerText)) {
  throw new Error("--initial-ledger must be a positive integer");
}
const initialLedger = Number(initialLedgerText);
if (!Number.isSafeInteger(initialLedger)) throw new Error("--initial-ledger exceeds safe integer");
if (existsSync(outputPath)) throw new Error(`output already exists: ${outputPath}`);

const actualCommit = execFileSync("git", ["-C", lucentRepo, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (!/^[a-f0-9]{40}$/.test(actualCommit)) throw new Error("invalid local source commit");

const deployment = readJson(deploymentPath, "local deployment");
const manifest = readJson(manifestPath, "local build manifest");
if (deployment.schema_version !== 1 || deployment.network?.name !== "local") {
  throw new Error("local deployment must be schema 1 on the local network");
}
if (manifest.network !== "local") throw new Error("local build manifest is for another network");
const deploymentContracts = requiredObject(deployment.contracts, "deployment.contracts");
const manifestContracts = requiredObject(manifest.contracts, "manifest.contracts");
const contracts: Record<string, { address: string; wasm_hash: string }> = {};
for (const [name, deploymentValue] of Object.entries(deploymentContracts)) {
  const deploymentAddress =
    typeof deploymentValue === "string" ? deploymentValue : deploymentValue?.address;
  if (typeof deploymentAddress !== "string") {
    throw new Error(`deployment contract ${name} has no address`);
  }
  const built = requiredObject(manifestContracts[name], `manifest.contracts.${name}`);
  if (built.address !== deploymentAddress) {
    throw new Error(`local contract address mismatch for ${name}`);
  }
  if (typeof built.wasm_hash !== "string" || !/^[a-f0-9]{64}$/.test(built.wasm_hash)) {
    throw new Error(`local contract ${name} has no canonical Wasm hash`);
  }
  if (!/^[a-z_]+$/.test(name)) throw new Error(`invalid local contract name: ${name}`);
  // Local rebuilds must match their deployment manifest, not historical testnet binaries.
  const wasm = resolve(lucentRepo, "target/wasm32v1-none/release", `${name}.wasm`);
  if (createHash("sha256").update(readFileSync(wasm)).digest("hex") !== built.wasm_hash) {
    throw new Error(`local build artifact hash mismatch for ${name}`);
  }
  contracts[name] = { address: deploymentAddress, wasm_hash: built.wasm_hash };
}
if (!contracts.branch_registration_coordinator) {
  throw new Error("local deployment omits branch_registration_coordinator");
}

const augmented = {
  ...deployment,
  source: { git_commit: actualCommit },
  local_build: true,
  initial_event_ledger: initialLedger,
  contracts,
};
mkdirSync(dirname(outputPath), { recursive: true, mode: 0o700 });
const temporary = `${outputPath}.tmp-${process.pid}`;
try {
  writeFileSync(temporary, `${JSON.stringify(augmented, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  linkSync(temporary, outputPath);
  unlinkSync(temporary);
} catch (error) {
  if (existsSync(temporary) && lstatSync(temporary).isFile()) unlinkSync(temporary);
  throw error;
}

process.stdout.write(
  `${JSON.stringify({ output: outputPath, sourceCommit: actualCommit, initialEventLedger: initialLedger, contractCount: Object.keys(contracts).length })}\n`,
);
