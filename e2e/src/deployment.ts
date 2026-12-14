import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PATH = resolve(HERE, "../.local/deployment.json");

export type DeploymentAccounts = {
  admin: string;
  issuer: string;
  treasury: string;
  borrower_a: string;
  borrower_b: string;
  /** Optional for older local manifests; fixture creates one if missing. */
  borrower_c?: string;
};

export type DeploymentContracts = {
  collateral_registry: string;
  star_usd_controller: string;
  xlm_usd_test_oracle: string;
  active_pool: string;
  default_pool: string;
  coll_surplus_pool: string;
  stability_pool: string;
  trove_manager: string;
  sorted_troves: string;
  borrower_operations: string;
  trove_nft: string;
  branch_manager: string;
  branch_registration_coordinator: string;
};

export type Deployment = {
  schema_version: number;
  network: {
    name: string;
    passphrase: string;
    rpc_url: string;
    horizon_url: string;
    friendbot_url: string;
  };
  accounts: DeploymentAccounts;
  assets: {
    native_xlm_sac: string;
    star_usd: {
      code: string;
      classic_asset: string;
      sac: string;
    };
  };
  contracts: DeploymentContracts;
  bootstrap: {
    trove_id: number;
    collateral_base_units: string;
    borrowed_base_units: string;
    annual_rate: string;
  };
  /**
   * Branch risk parameters from the deploy profile (JSON numbers or strings).
   * Prefer `riskParamBigint` over hardcoding profile defaults in journeys.
   */
  risk_parameters: Record<string, number | string>;
};

/** Read a risk parameter as bigint (profile values are fixed-point integers). */
export function riskParamBigint(
  deployment: Deployment,
  key: string,
): bigint {
  const raw = deployment.risk_parameters[key];
  if (raw === undefined || raw === null || raw === "") {
    throw new Error(`deployment.risk_parameters.${key} is missing`);
  }
  return BigInt(String(raw));
}

export function deploymentPath(): string {
  return process.env.E2E_DEPLOYMENT ?? DEFAULT_PATH;
}

export function loadDeployment(path = deploymentPath()): Deployment {
  if (!existsSync(path)) {
    throw new Error(
      `deployment manifest not found at ${path}. Run: e2e/scripts/bootstrap-local.sh`,
    );
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as Deployment;
  if (raw.schema_version !== 1) {
    throw new Error(`unsupported deployment schema_version: ${raw.schema_version}`);
  }
  for (const key of [
    "borrower_operations",
    "trove_manager",
    "trove_nft",
    "stability_pool",
    "active_pool",
    "branch_manager",
  ] as const) {
    if (!raw.contracts[key]) {
      throw new Error(`deployment missing contracts.${key}`);
    }
  }
  return raw;
}
