// Regenerates a committed browser-safe config from a published deployment
// manifest. Unlike the local config this output IS committed, so CI builds
// ship working public networks without needing the repo's e2e state. It also
// writes the public address list under public/deployments/.
//
// Usage: tsx scripts/sync-public-deployment.ts <testnet|mainnet>
//
// A bound indexer must answer with the pinned fingerprint, or the sync fails.
// LUCENT_SKIP_INDEXER_CHECK=1 skips that check (for example while the indexer
// is being redeployed); the browser then reports the mismatch instead.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkIndexerBinding } from "../src/config/indexer-binding.ts";
import { publishedDeployment } from "../src/config/published-deployment.ts";
import { sanitizeMainnetDeployment, sanitizeTestnetDeployment, withIndexer } from "../src/config/sanitize.ts";
import type { SanitizedDeployment } from "../src/config/types.ts";
import { resolveIndexerFromEnv } from "./indexer-env.ts";

const NETWORKS = {
  testnet: { manifest: "testnet-xlm.json", sanitize: sanitizeTestnetDeployment },
  mainnet: { manifest: "mainnet-xlm.json", sanitize: sanitizeMainnetDeployment },
} as const;

const network = process.argv[2];
if (network !== "testnet" && network !== "mainnet") {
  console.error("Usage: sync-public-deployment.ts <testnet|mainnet>");
  process.exit(1);
}
const { manifest, sanitize } = NETWORKS[network];

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, "../../deployments", manifest);
const dest = resolve(here, `../src/config/generated/${network}-deployment.json`);
const published = resolve(here, `../public/deployments/${network}.json`);
const loopback = (url: string) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);

if (!existsSync(source)) {
  console.error(`Deployment manifest not found at ${source}`);
  process.exit(1);
}

try {
  const raw = JSON.parse(readFileSync(source, "utf8")) as Record<string, unknown>;
  let { config: sanitized, overlay } = resolveIndexerFromEnv(sanitize(raw), {
    allowLoopback: process.env.LUCENT_ALLOW_LOOPBACK_INDEXER === "1",
  });

  // Carry a previously bound public indexer forward for the same deployment.
  // CI regenerates without the gitignored address book — see withIndexer.
  if (!sanitized.indexer && !overlay && existsSync(dest)) {
    const previous = JSON.parse(readFileSync(dest, "utf8")) as Partial<SanitizedDeployment>;
    const sameDeployment = previous.network?.passphrase === sanitized.network.passphrase &&
      previous.assets?.native_xlm_sac === sanitized.assets.native_xlm_sac &&
      previous.assets?.star_usd?.sac === sanitized.assets.star_usd.sac &&
      Object.entries(sanitized.contracts).every(([key, address]) =>
        previous.contracts?.[key as keyof SanitizedDeployment["contracts"]] === address);
    if (sameDeployment && previous.indexer?.url && !loopback(previous.indexer.url)) {
      sanitized = withIndexer(sanitized, previous.indexer);
      console.log(`carried forward indexer ${previous.indexer.url}`);
    }
  }

  // Never ship a binding the indexer does not serve.
  if (sanitized.indexer && !loopback(sanitized.indexer.url)) {
    if (process.env.LUCENT_SKIP_INDEXER_CHECK === "1") {
      console.warn(`skipped the liveness check for ${sanitized.indexer.url} (LUCENT_SKIP_INDEXER_CHECK=1)`);
    } else {
      const problem = await checkIndexerBinding(sanitized.indexer);
      if (problem) {
        throw new Error(`${problem}. If the indexer was redeployed, rebind it with LUCENT_INDEXER_URL and ` +
          `LUCENT_INDEXER_ADDRESS_BOOK (see README), or set LUCENT_SKIP_INDEXER_CHECK=1 to build anyway.`);
      }
      console.log(`indexer ${sanitized.indexer.url} serves fingerprint ${sanitized.indexer.fingerprint.slice(0, 12)}`);
    }
  }

  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, `${JSON.stringify(sanitized, null, 2)}\n`);
  console.log(`wrote ${dest} (fingerprint ${sanitized.fingerprint.slice(0, 12)})`);
  mkdirSync(dirname(published), { recursive: true });
  writeFileSync(published, `${JSON.stringify(publishedDeployment(network, raw, sanitized), null, 2)}\n`);
  console.log(`wrote ${published}`);
  if (overlay) {
    // One overlay per network, so binding a dev indexer to one leaves the other alone.
    const overlayPath = resolve(dirname(dest), `indexer.${network}.dev.json`);
    writeFileSync(overlayPath, `${JSON.stringify(overlay, null, 2)}\n`);
    console.log(`wrote ${overlayPath} (dev only, gitignored, never bundled in a production build)`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
