// Read-only generator for the TTL reviewed inventory seed of a deployment with no actor history.
//
// It scans every event of the five contracts the TTL keeper replays (BorrowerOperations,
// TroveManager, StabilityPool, CollateralSurplusPool, TroveNft) from --from-ledger to the latest
// closed ledger. If any event could introduce a registered batch manager, Stability Pool depositor
// or surplus claimant, it exits without writing: such a deployment needs a manually enumerated,
// human-reviewed seed. Otherwise it writes the (empty-actor) seed and prints its SHA-256.
// It also exits without writing if the scan did not provably reach the claimed coverage ledger
// (page cap hit, or --from-ledger too close to or older than the RPC retention), if the RPC's
// network passphrase is not the selected environment's, or if --from-ledger is later than the
// manifest's deploy ledger (override: --allow-from-ledger-after-deployment). The seed file is
// written atomically (temp file + rename); every failure exits non-zero with nothing on stdout.
//
//   LUCENT_DEPLOYMENT_FILE=../deployments/mainnet-xlm.json LUCENT_RPC_URL=<rpc> \
//     node --import tsx scripts/ttl-inventory-seed.ts --from-ledger <ledger> --out <seed.json> \
//     [--reviewer "<name>"] [--reviewed-at <ISO-8601 with offset>] [--max-pages <n>]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { eventTopicText } from "../src/shared/stellar/event-topics.js";
import { createRpcServer } from "../src/shared/stellar/rpc-server.js";
import {
  EVENT_PAGE_SIZE,
  MAX_EVENT_PAGES,
  assertManifestNetwork,
  buildSeedBody,
  checkFromLedgerAgainstDeployment,
  scanEvents,
  writeFileAtomic,
} from "./ttl-inventory-scan.js";

const ACTOR_EVENTS = new Set([
  "interest/batch_manager",
  "interest/batch_parameters",
  "stability_pool/deposit",
  "stability_pool/collateral_claimed",
  "surplus/accounted",
  "surplus/claimed",
]);
const NETWORKS: Record<string, string> = {
  mainnet: "Public Global Stellar Network ; September 2015",
  testnet: "Test SDF Network ; September 2015",
};

function flag(name: string): boolean {
  return process.argv.includes(name);
}

function option(name: string, fallback: string | null = null): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

async function main(): Promise<void> {
  const manifestPath = process.env.LUCENT_DEPLOYMENT_FILE;
  const rpcUrl = process.env.LUCENT_RPC_URL;
  const environment = process.env.LUCENT_ENV ?? "mainnet";
  const fromLedger = Number(option("--from-ledger"));
  const out = option("--out");
  const maxPages = Number(option("--max-pages", String(MAX_EVENT_PAGES)));
  if (!manifestPath || !rpcUrl || !out || !Number.isInteger(fromLedger) || fromLedger < 1) {
    throw new Error(
      "usage: LUCENT_DEPLOYMENT_FILE=... LUCENT_RPC_URL=... node --import tsx scripts/ttl-inventory-seed.ts --from-ledger <n> --out <file>",
    );
  }
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error("--max-pages must be >= 1");
  const networkPassphrase = NETWORKS[environment];
  if (!networkPassphrase) throw new Error("LUCENT_ENV must be mainnet or testnet");

  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assertManifestNetwork({ environment, expectedPassphrase: networkPassphrase, manifest });
  const warning = checkFromLedgerAgainstDeployment({
    fromLedger,
    manifest,
    allowLaterStart: flag("--allow-from-ledger-after-deployment"),
  });
  if (warning) process.stderr.write(`warning: ${warning}\n`);
  const contractIds = {
    borrower_operations: manifest.contracts.borrower_operations.address,
    trove_manager: manifest.contracts.trove_manager.address,
    stability_pool: manifest.contracts.stability_pool.address,
    coll_surplus_pool: manifest.contracts.coll_surplus_pool.address,
    trove_nft: manifest.contracts.trove_nft.address,
  };
  const nameById = Object.fromEntries(Object.entries(contractIds).map(([k, v]) => [v, k]));
  const server = createRpcServer({ url: rpcUrl, timeoutMs: 30_000 });

  const { events, closed } = await scanEvents({
    fromLedger,
    maxPages,
    network: {
      expectedPassphrase: networkPassphrase,
      fetchPassphrase: async () => (await server.getNetwork()).passphrase,
    },
    fetchPage: async ({ startLedger, cursor }) => {
      const response = await server.getEvents({
        filters: [{ type: "contract", contractIds: Object.values(contractIds) }],
        ...(cursor ? { cursor } : { startLedger }),
        limit: EVENT_PAGE_SIZE,
      });
      return {
        cursor: response.cursor,
        latestLedger: response.latestLedger,
        oldestLedger: response.oldestLedger,
        events: response.events.map((event) => {
          // Only the first two topics classify an event; a topic the SDK cannot convert (such as a
          // muxed contract address) must not abort the scan, and any actor event vetoes the seed.
          const topics = event.topic.map(eventTopicText);
          return {
            id: event.id,
            ledger: event.ledger,
            contract:
              nameById[(event.contractId?.contractId?.() ?? event.contractId) as string] ??
              "unknown",
            topic: `${topics[0] ?? ""}/${topics[1] ?? ""}`,
          };
        }),
      };
    },
  });
  // The veto counts every fetched event, including any above `closed` from the page that proved
  // coverage: conservative on purpose, so an actor event at closed + 1 blocks the seed instead of
  // being left to replay. `scannedEvents` below reports the same fetched count.
  const actorEvents = events.filter((event) => ACTOR_EVENTS.has(event.topic));
  if (actorEvents.length > 0) {
    throw new Error(
      `${actorEvents.length} actor-bearing events exist; this deployment needs a manually enumerated and reviewed seed`,
    );
  }
  const body = buildSeedBody({
    environment,
    networkPassphrase,
    contractIds,
    fromLedger,
    closed,
    events,
    manifestBytes,
    sourceCommit: manifest.source.git_commit,
    reviewedAt: option(
      "--reviewed-at",
      new Date().toISOString().replace(/\.\d+Z$/, "+00:00"),
    ) as string,
    reviewer: option(
      "--reviewer",
      "automated read-only event scan (no human review recorded)",
    ) as string,
  });
  writeFileAtomic(out, body);
  // Printed only after the seed is in place.
  process.stdout.write(
    `${JSON.stringify({ out, seedLedger: closed, scannedEvents: events.length, sha256: createHash("sha256").update(body).digest("hex") })}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
