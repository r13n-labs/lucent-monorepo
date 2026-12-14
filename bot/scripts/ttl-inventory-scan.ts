// Network-free logic of the TTL inventory seed generator (see ttl-inventory-seed.ts): event paging,
// the coverage proof, seed assembly and the atomic output write. Everything here takes its I/O as
// injected functions so it can be unit tested without an RPC node.
//
// The seed claims `throughLedger` as its coverage ledger, and the TTL keeper resumes replay at
// `seedLedger + 1`. Every event up to the claimed ledger must therefore have been scanned: a seed
// that overstates coverage permanently hides actors from the keeper and lets their storage expire.
// The scan returns only on proof of coverage, and throws otherwise.
//
// Cursor semantics this relies on (stellar-rpc v29.0.1 and main, `methods/get_events.go`, and
// `protocols/rpc/cursor.go` in go-stellar-sdk):
//   - A cursor/event ID is `%019d-%010d`: the TOID `ledger << 32 | tx << 12 | op` (tx 20 bits, op
//     12 bits), then the event index. Events are returned in ascending ID order.
//   - A page that stopped because of the limit (or, on main, the response byte budget) carries the
//     ID of its last event as cursor. Page length is NOT evidence that the window is exhausted: the
//     byte budget makes a page shorter than the limit while more events remain, possibly in the
//     same ledger.
//   - A page whose scan ran to the end of the search window carries the end-of-window cursor
//     `MaxCursor{ledger: endLedger - 1}`: TOID `ledger << 32 | 0xFFFFFFFF`, event 4294967295. The
//     window is `[start, min(start.ledger + 10000, latest + 1))`, so this cursor proves every
//     matching event with ID below it was returned.
//   - Pagination resumes strictly after the cursor.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
  type PathLike,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export type ScannedEvent = {
  id: string;
  ledger: number;
  contract: string;
  topic: string;
};

export type EventPage = {
  events: ScannedEvent[];
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
};

/** Fetches one page: from `startLedger` when `cursor` is null, otherwise from `cursor`. */
export type EventPageFetcher = (query: {
  startLedger: number;
  cursor: string | null;
}) => Promise<EventPage>;

export type EventScan = {
  events: ScannedEvent[];
  /** Latest ledger reported by the final page. */
  latest: number;
  /** Ledger the scan provably covered: the latest closed ledger, `latest - 2`. */
  closed: number;
};

export const EVENT_PAGE_SIZE = 200;
export const MAX_EVENT_PAGES = 10_000;

/**
 * `--from-ledger` must exceed the RPC's `oldestLedger` by at least this many ledgers on every page
 * response. The server reads the ledger range and the events in separate steps and prunes the
 * oldest ledger as each new one is ingested (about one per 5-6 s on mainnet), so a ledger that is
 * `oldestLedger` when reported can already be gone when the events are read. A request is bounded
 * by an RPC timeout of tens of seconds, i.e. a handful of ledgers; 60 ledgers (about 5 minutes) is
 * an order of magnitude of slack and costs an operator nothing, since a deployment ledger that
 * close to the retention edge is about to become unscannable anyway.
 */
export const RETENTION_SAFETY_MARGIN_LEDGERS = 60;

const MAX_TOID = (1n << 63n) - 1n;
const MAX_EVENT_INDEX = (1n << 32n) - 1n;
const MAX_LEDGER = (1n << 31n) - 1n;
const END_OF_LEDGER_BITS = (1n << 32n) - 1n;

export type ParsedCursor = {
  ledger: number;
  /** The TOID part: `ledger << 32 | tx << 12 | op`. */
  toid: bigint;
  event: bigint;
  /** True for the server's `MaxCursor` for `ledger`: nothing in that ledger sorts after it. */
  endOfWindow: boolean;
};

/** Parses a server cursor or event ID strictly (`%019d-%010d`); throws on anything else. */
export function parseCursor(cursor: unknown): ParsedCursor {
  if (typeof cursor !== "string") throw new Error(`malformed RPC cursor: not a string`);
  const match = /^(\d{19})-(\d{10})$/.exec(cursor);
  if (!match) throw new Error(`malformed RPC cursor: ${JSON.stringify(cursor)}`);
  const toid = BigInt(match[1] as string);
  const event = BigInt(match[2] as string);
  const ledger = toid >> 32n;
  if (toid > MAX_TOID || event > MAX_EVENT_INDEX || ledger < 1n || ledger > MAX_LEDGER) {
    throw new Error(`malformed RPC cursor: ${JSON.stringify(cursor)} is out of range`);
  }
  return {
    ledger: Number(ledger),
    toid,
    event,
    endOfWindow: (toid & END_OF_LEDGER_BITS) === END_OF_LEDGER_BITS && event === MAX_EVENT_INDEX,
  };
}

function compareCursors(a: ParsedCursor, b: ParsedCursor): number {
  if (a.toid !== b.toid) return a.toid < b.toid ? -1 : 1;
  if (a.event !== b.event) return a.event < b.event ? -1 : 1;
  return 0;
}

/**
 * Coverage through `closed` is proven only by a cursor strictly beyond ledger `closed` (events are
 * returned in ascending ID order, so everything in ledgers `<= closed` precedes it), or by the
 * server's end-of-window cursor at or beyond `closed` (the scan ran to the end of a window that
 * includes `closed`). A short page, or an event cursor inside ledger `closed`, proves nothing.
 */
export function provesCoverage(cursor: ParsedCursor, closed: number): boolean {
  return cursor.ledger > closed || (cursor.endOfWindow && cursor.ledger >= closed);
}

/** Throws unless the RPC reports exactly the expected network passphrase. */
export async function assertRpcNetwork(options: {
  expectedPassphrase: string;
  fetchPassphrase: () => Promise<string>;
}): Promise<void> {
  const actual = await options.fetchPassphrase();
  if (actual !== options.expectedPassphrase) {
    throw new Error(
      `RPC network passphrase ${JSON.stringify(actual)} does not match the expected ${JSON.stringify(
        options.expectedPassphrase,
      )}; refusing to scan the wrong network`,
    );
  }
}

/**
 * Pages through events from `fromLedger` and returns only on proof of coverage through the latest
 * closed ledger (`latest - 2`, with `latest` taken from the page being judged): see `provesCoverage`.
 * If `maxPages` is exhausted first, the scan throws instead of returning a partial result; a scan
 * whose final permitted page proves coverage is accepted.
 */
export async function scanEvents(options: {
  fetchPage: EventPageFetcher;
  fromLedger: number;
  /** Checked against the RPC's `getNetwork` before any event is requested. */
  network: { expectedPassphrase: string; fetchPassphrase: () => Promise<string> };
  maxPages?: number;
  pageSize?: number;
}): Promise<EventScan> {
  const { fetchPage, fromLedger } = options;
  const maxPages = options.maxPages ?? MAX_EVENT_PAGES;
  const pageSize = options.pageSize ?? EVENT_PAGE_SIZE;
  await assertRpcNetwork(options.network);
  const events: ScannedEvent[] = [];
  let cursor: string | null = null;
  let previous: ParsedCursor | null = null;
  let latest: number | null = null;
  let reachedLedger = fromLedger;
  for (let page = 0; page < maxPages; page += 1) {
    const response = await fetchPage({ startLedger: fromLedger, cursor });
    if (fromLedger < response.oldestLedger + RETENTION_SAFETY_MARGIN_LEDGERS) {
      throw new Error(
        `--from-ledger ${fromLedger} is within ${RETENTION_SAFETY_MARGIN_LEDGERS} ledgers of, or predates, the RPC retention (oldest ledger ${response.oldestLedger}); the start of the history could be pruned while it is read`,
      );
    }
    const pageCursor = parseCursor(response.cursor);
    if (pageCursor.ledger < fromLedger || pageCursor.ledger > response.latestLedger) {
      throw new Error(
        `RPC cursor ${response.cursor} is outside the scanned range ${fromLedger}-${response.latestLedger}`,
      );
    }
    if (previous !== null && compareCursors(pageCursor, previous) <= 0) {
      throw new Error(`RPC cursor ${response.cursor} did not advance past ${cursor}`);
    }
    if (response.events.length > pageSize) {
      throw new Error(`RPC returned ${response.events.length} events for a limit of ${pageSize}`);
    }
    let last = previous;
    for (const event of response.events) {
      const id = parseCursor(event.id);
      if (id.ledger !== event.ledger) {
        throw new Error(`RPC event ${event.id} reports ledger ${event.ledger}`);
      }
      if (last !== null && compareCursors(id, last) <= 0) {
        throw new Error(`RPC event ${event.id} is not in ascending order`);
      }
      last = id;
    }
    if (last !== null && compareCursors(pageCursor, last) < 0) {
      throw new Error(`RPC cursor ${response.cursor} precedes the page's last event`);
    }
    latest = response.latestLedger;
    events.push(...response.events);
    cursor = response.cursor;
    previous = pageCursor;
    reachedLedger = pageCursor.ledger;
    if (provesCoverage(pageCursor, latest - 2)) {
      return { events, latest, closed: latest - 2 };
    }
  }
  throw new Error(
    `event scan stopped after ${maxPages} pages at ledger ${reachedLedger}, short of the latest closed ledger ${
      latest === null ? "unknown" : latest - 2
    }; no seed written. Do not raise --from-ledger to get under the cap: that discards history and can omit actors. Keep the lower bound at the deployment ledger (or the previously reviewed coverage boundary) and rerun with a higher page cap (--max-pages) or a resumable scan`,
  );
}

const MANIFEST_NETWORK: Record<string, string> = { mainnet: "public", testnet: "testnet" };

/** Throws if the manifest declares a network or passphrase other than the selected environment's. */
export function assertManifestNetwork(options: {
  environment: string;
  expectedPassphrase: string;
  manifest: { network?: unknown; release?: { network_passphrase?: unknown } };
}): void {
  const { environment, expectedPassphrase, manifest } = options;
  const declared = manifest.network;
  if (declared !== undefined && declared !== MANIFEST_NETWORK[environment]) {
    throw new Error(
      `manifest network ${JSON.stringify(declared)} does not match LUCENT_ENV=${environment}`,
    );
  }
  const passphrase = manifest.release?.network_passphrase;
  if (passphrase !== undefined && passphrase !== expectedPassphrase) {
    throw new Error(
      `manifest network passphrase ${JSON.stringify(passphrase)} does not match LUCENT_ENV=${environment}`,
    );
  }
}

/**
 * `ttl.deploy.start_ledger` in the deployment manifest is the ledger at which the deploy TTL
 * extension of the contract entries began, so every contract already existed by then. Scanning from
 * a later ledger can silently skip the contracts' earliest events and actors, so it needs an
 * explicit override. The manifest carries no creation ledger; this is an upper bound on it, not an
 * exact one, so `--from-ledger` equal to it is still the operator's responsibility to justify.
 * Returns a warning when the manifest has no such bound.
 */
export function checkFromLedgerAgainstDeployment(options: {
  fromLedger: number;
  manifest: { ttl?: { deploy?: { start_ledger?: unknown } } };
  allowLaterStart: boolean;
}): string | null {
  const bound = options.manifest.ttl?.deploy?.start_ledger;
  if (bound === undefined) {
    return "manifest carries no ttl.deploy.start_ledger; --from-ledger cannot be checked against the deployment";
  }
  if (typeof bound !== "number" || !Number.isInteger(bound) || bound < 1) {
    throw new Error("manifest ttl.deploy.start_ledger is not a positive integer");
  }
  if (options.fromLedger > bound && !options.allowLaterStart) {
    throw new Error(
      `--from-ledger ${options.fromLedger} is later than the manifest's deploy ledger ${bound} (ttl.deploy.start_ledger); history before it would be skipped. Start at the deployment ledger, or pass --allow-from-ledger-after-deployment if a reviewed seed covers the earlier history`,
    );
  }
  return null;
}

/**
 * Builds the seed file body. The key order, evidence inputs and trailing newline are the
 * externally visible format; `closed` is `scanEvents`' coverage ledger.
 *
 * `events` includes events fetched above `closed` (the page that proves coverage can extend past
 * it). The caller's actor veto deliberately counts them too, which is conservative: an actor event
 * at `closed + 1` blocks the seed rather than being silently left to replay. The evidence hash
 * covers only events at or below `closed`.
 */
export function buildSeedBody(input: {
  environment: string;
  networkPassphrase: string;
  contractIds: Record<string, string>;
  fromLedger: number;
  closed: number;
  events: ScannedEvent[];
  manifestBytes: Buffer;
  sourceCommit: string;
  reviewedAt: string;
  reviewer: string;
}): string {
  const { environment, closed } = input;
  const evidence = {
    environment,
    contracts: input.contractIds,
    fromLedger: input.fromLedger,
    throughLedger: closed,
    events: input.events.filter((event) => event.ledger <= closed),
  };
  const seed = {
    schema_version: 1,
    environment,
    network_passphrase_sha256: createHash("sha256").update(input.networkPassphrase).digest("hex"),
    manifest_fingerprint: createHash("sha256").update(input.manifestBytes).digest("hex"),
    source_commit: input.sourceCommit,
    seed_ledger: String(closed),
    reviewed_at: input.reviewedAt,
    reviewer: input.reviewer,
    evidence_sha256: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
    branches: [
      {
        branch_id: "xlm",
        registered_batch_managers: [],
        stability_depositors: [],
        surplus_claimants: [],
      },
    ],
  };
  return `${JSON.stringify(seed, null, 2)}\n`;
}

/**
 * Writes `body` to `path` by creating a temp file in the same directory, flushing it, and renaming
 * it into place, so a failure never leaves a truncated file and an existing file survives intact.
 */
export function writeFileAtomic(
  path: string,
  body: string,
  io: { rename?: (from: PathLike, to: PathLike) => void } = {},
): void {
  const rename = io.rename ?? renameSync;
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    rename(temp, path);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // already failing; keep the original error
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // the temp file may not exist
    }
    throw error;
  }
}
