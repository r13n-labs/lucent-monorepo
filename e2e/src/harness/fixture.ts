import { Keypair } from "@stellar/stellar-sdk";
import {
  ensureCliIdentity,
  ensureFunded,
  loadOrCreateKeypair,
  topUpFromFriendbot,
} from "../accounts.js";
import { LucentClients } from "../clients.js";
import { ORACLE_PRICE_020 } from "../constants.js";
import { loadDeployment, type Deployment } from "../deployment.js";
import { loadNetwork, type NetworkConfig } from "../network.js";
import { changeTrustStarUsd } from "./invoke.js";

export type Fixture = {
  network: NetworkConfig;
  deployment: Deployment;
  clients: LucentClients;
  admin: Keypair;
  borrowerA: Keypair;
  borrowerB: Keypair;
  /** Liquidation target / third journey actor. */
  borrowerC: Keypair;
  issuerPublicKey: string;
  /** Reviewed mock oracle price restored after liquidation journeys. */
  originalOraclePrice: bigint;
};

let cached: Fixture | null = null;

export function reuseLocalEnabled(): boolean {
  return process.env.E2E_REUSE_LOCAL === "1" || process.env.E2E_RESUME === "1";
}

/**
 * Load the bootstrap-local deployment and prepare user accounts.
 * Requires e2e/scripts/bootstrap-local.sh to have written .local/deployment.json.
 *
 * Reusing an existing `e2e/.local` tree is opt-in (`E2E_REUSE_LOCAL=1`) and
 * prints a warning. Default assurance runs expect a fresh bootstrap.
 */
export async function getFixture(): Promise<Fixture> {
  if (cached) {
    return cached;
  }

  if (reuseLocalEnabled()) {
    console.warn(
      "[e2e] reusing e2e/.local; this is opt-in developer acceleration, not assurance evidence",
    );
  }

  const deployment = loadDeployment();
  const network: NetworkConfig = {
    rpcUrl: process.env.E2E_RPC_URL ?? deployment.network.rpc_url,
    horizonUrl: process.env.E2E_HORIZON_URL ?? deployment.network.horizon_url,
    passphrase:
      process.env.E2E_NETWORK_PASSPHRASE ?? deployment.network.passphrase,
    friendbotUrl:
      process.env.E2E_FRIENDBOT_URL ?? deployment.network.friendbot_url,
  };

  // Prefer secrets from bootstrap (.local/keys/*) so they match deployment accounts.
  ensureCliIdentity("admin");
  ensureCliIdentity("borrower_a");
  ensureCliIdentity("borrower_b");
  ensureCliIdentity("borrower_c");

  const admin = loadOrCreateKeypair("admin");
  const borrowerA = loadOrCreateKeypair("borrower_a");
  const borrowerB = loadOrCreateKeypair("borrower_b");
  const borrowerC = loadOrCreateKeypair("borrower_c");

  if (admin.publicKey() !== deployment.accounts.admin) {
    throw new Error(
      `admin key mismatch: keyfile ${admin.publicKey()} vs deployment ${deployment.accounts.admin}`,
    );
  }
  if (borrowerA.publicKey() !== deployment.accounts.borrower_a) {
    throw new Error(
      `borrower_a key mismatch: keyfile ${borrowerA.publicKey()} vs deployment ${deployment.accounts.borrower_a}`,
    );
  }
  if (borrowerB.publicKey() !== deployment.accounts.borrower_b) {
    throw new Error(
      `borrower_b key mismatch: keyfile ${borrowerB.publicKey()} vs deployment ${deployment.accounts.borrower_b}`,
    );
  }
  if (
    deployment.accounts.borrower_c &&
    borrowerC.publicKey() !== deployment.accounts.borrower_c
  ) {
    throw new Error(
      `borrower_c key mismatch: keyfile ${borrowerC.publicKey()} vs deployment ${deployment.accounts.borrower_c}`,
    );
  }

  await ensureFunded(network, admin);
  await ensureFunded(network, borrowerA);
  await ensureFunded(network, borrowerB);
  await ensureFunded(network, borrowerC);

  // Re-top-up native XLM so long-lived local deployments still have collateral
  // headroom after many journey runs (Friendbot is local-only friendly).
  for (const kp of [admin, borrowerA, borrowerB, borrowerC]) {
    await topUpFromFriendbot(network, kp.publicKey());
  }

  // Give local Quickstart a beat after bootstrap/friendbot before heavy invokes.
  await new Promise((r) => setTimeout(r, 2000));

  const assetCode = deployment.assets.star_usd.code;
  const issuer = deployment.accounts.issuer;

  for (const user of [admin, borrowerA, borrowerB, borrowerC]) {
    try {
      await changeTrustStarUsd({
        network,
        source: user,
        assetCode,
        issuer,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/already|op_already/i.test(msg)) {
        throw err;
      }
    }
  }

  const clients = new LucentClients(network, deployment);
  clients.registerBorrowerC(borrowerC.publicKey());

  // Ensure the mock oracle is at the reviewed price before any journey starts.
  // Liquidation suites lower it and restore in afterAll; a prior crash may leave it low.
  const originalOraclePrice = ORACLE_PRICE_020;
  try {
    await clients.restoreOraclePrice(admin, originalOraclePrice);
  } catch (err) {
    console.warn(
      `[e2e] could not restore oracle price at fixture load: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  cached = {
    network,
    deployment,
    clients,
    admin,
    borrowerA,
    borrowerB,
    borrowerC,
    issuerPublicKey: issuer,
    originalOraclePrice,
  };
  return cached;
}

export function resetFixtureCache(): void {
  cached = null;
}
