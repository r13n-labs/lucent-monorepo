import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { attachIndexer } from "../src/config/sanitize.ts";
import type { SanitizedDeployment } from "../src/config/types.ts";

/** A dev-only indexer, kept out of the committed config. */
export type DevIndexerOverlay = { network: string; url: string; fingerprint: string };

/**
 * Resolve the indexer named by the environment, if any.
 *
 * Both deployment sync scripts read the same two variables and must agree that
 * setting only one of them is an error, so the check lives here rather than
 * being restated — and allowed to drift — in each script.
 *
 * A loopback indexer is returned as an `overlay` instead of being attached:
 * `testnet-deployment.json` is committed and bundled into production builds, so
 * a `http://127.0.0.1:...` URL written into it would be served to real
 * visitors. The caller writes the overlay to a gitignored file that only dev
 * builds read. `config` is then returned untouched, keeping the fingerprint
 * that matches what is actually written.
 */
export function resolveIndexerFromEnv(
  config: SanitizedDeployment,
  options: { allowLoopback?: boolean } = {},
): { config: SanitizedDeployment; overlay: DevIndexerOverlay | null } {
  const url = process.env.LUCENT_INDEXER_URL;
  const bookPath = process.env.LUCENT_INDEXER_ADDRESS_BOOK;
  if (Boolean(url) !== Boolean(bookPath)) {
    throw new Error("Set both LUCENT_INDEXER_URL and LUCENT_INDEXER_ADDRESS_BOOK, or neither");
  }
  if (!url || !bookPath) return { config, overlay: null };

  // Always attach first: this validates the URL and that the address book
  // describes the same deployment.
  const book = JSON.parse(readFileSync(resolve(bookPath), "utf8")) as unknown;
  const attached = attachIndexer(config, url, book, options);
  const indexer = attached.indexer!;

  if (process.env.LUCENT_ALLOW_LOOPBACK_INDEXER !== "1") {
    return { config: attached, overlay: null };
  }
  return {
    config,
    overlay: { network: config.network.name, url: indexer.url, fingerprint: indexer.fingerprint },
  };
}
