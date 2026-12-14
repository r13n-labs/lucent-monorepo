import { createHash } from "node:crypto";

/**
 * Identity of an indexed dataset. The indexer refuses to start on a database
 * recorded under another fingerprint, and the frontend and monitor pin it.
 *
 * `storageVersions` is left out: it only guards which contract layouts the
 * reads accept and does not change what is indexed, so adding or updating it
 * must not force a re-index.
 */
export function addressBookFingerprint(addressBook: object): string {
  const { storageVersions: _guard, ...identity } = addressBook as Record<string, unknown>;
  return createHash("sha256").update(JSON.stringify(identity, null, 2)).digest("hex");
}
