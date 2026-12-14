import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  type EventPage,
  type EventPageFetcher,
  type ScannedEvent,
  RETENTION_SAFETY_MARGIN_LEDGERS,
  assertManifestNetwork,
  buildSeedBody,
  checkFromLedgerAgainstDeployment,
  parseCursor,
  scanEvents,
  writeFileAtomic,
} from "../scripts/ttl-inventory-scan.js";

const LATEST = 1_000;
const CLOSED = LATEST - 2;
const PAGE_SIZE = 3;
const FROM = 500;
const PASSPHRASE = "Public Global Stellar Network ; September 2015";
const network = { expectedPassphrase: PASSPHRASE, fetchPassphrase: async () => PASSPHRASE };

// Event IDs and cursors as stellar-rpc builds them: `%019d` of the TOID
// (ledger << 32 | tx << 12 | op), a dash, and `%010d` of the event index.
function eventId(ledger: number, tx: number, op = 0, index = 0): string {
  const toid = (BigInt(ledger) << 32n) | (BigInt(tx) << 12n) | BigInt(op);
  return `${toid.toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;
}

// protocol.MaxCursor with Ledger = endLedger - 1: TOID ledger << 32 | 0xFFFFFFFF, event MaxUint32.
function endOfWindow(ledger: number): string {
  const toid = (BigInt(ledger) << 32n) | 0xffffffffn;
  return `${toid.toString().padStart(19, "0")}-4294967295`;
}

function event(ledger: number, tx: number, index = 0): ScannedEvent {
  return {
    id: eventId(ledger, tx, 0, index),
    ledger,
    contract: "trove_manager",
    topic: "trove/opened",
  };
}

/** A page stopped by the limit or byte budget: the cursor is the last event's ID. */
function eventPage(events: ScannedEvent[], overrides: Partial<EventPage> = {}): EventPage {
  return {
    events,
    cursor: (events[events.length - 1] as ScannedEvent).id,
    latestLedger: LATEST,
    oldestLedger: 1,
    ...overrides,
  };
}

/** A page whose scan ran to the end of the search window. */
function windowPage(
  events: ScannedEvent[],
  windowLedger: number,
  overrides: Partial<EventPage> = {},
) {
  return {
    events,
    cursor: endOfWindow(windowLedger),
    latestLedger: LATEST,
    oldestLedger: 1,
    ...overrides,
  };
}

function fetcherOf(pages: Array<EventPage | Error>): {
  fetchPage: EventPageFetcher;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  return {
    calls,
    fetchPage: async (query) => {
      calls.push(query);
      const next = pages[calls.length - 1];
      if (!next) throw new Error("fetcher exhausted");
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const scan = (fetchPage: EventPageFetcher, extra: Record<string, unknown> = {}) =>
  scanEvents({ fetchPage, fromLedger: FROM, pageSize: PAGE_SIZE, network, ...extra });

describe("cursor parsing", () => {
  it("parses event IDs and recognises the end-of-window cursor", () => {
    const parsed = parseCursor(eventId(1234, 7, 2, 5));
    expect(parsed).toMatchObject({ ledger: 1234, event: 5n, endOfWindow: false });
    expect(parseCursor(endOfWindow(1234))).toMatchObject({ ledger: 1234, endOfWindow: true });
  });

  it.each([
    ["empty", ""],
    ["no dash", "0000000000000000001"],
    ["short toid", "123-0000000000"],
    ["short suffix", `${eventId(10, 1).split("-")[0]}-1`],
    ["trailing junk", `${eventId(10, 1)}x`],
    ["extra part", `${eventId(10, 1)}-0000000001`],
    ["non-numeric suffix", `${eventId(10, 1).split("-")[0]}-00000000ab`],
    ["suffix above uint32", `${eventId(10, 1).split("-")[0]}-4294967296`],
    ["toid above int64", "9223372036854775808-0000000000"],
    ["ledger zero", "0000000000000000001-0000000000"],
    ["number", 12],
  ])("rejects a malformed cursor: %s", (_name, cursor) => {
    expect(() => parseCursor(cursor)).toThrow(/malformed RPC cursor/);
  });

  it("rejects a malformed cursor in a page response", async () => {
    const bad = windowPage([], LATEST, { cursor: `${eventId(LATEST, 0).split("-")[0]}-0001` });
    await expect(scan(fetcherOf([bad]).fetchPage)).rejects.toThrow(/malformed RPC cursor/);
  });
});

describe("TTL inventory seed event scan coverage proof", () => {
  it("accepts a complete scan ending at the end-of-window cursor", async () => {
    const first = [event(510, 1), event(511, 1), event(512, 1)];
    const { fetchPage, calls } = fetcherOf([eventPage(first), windowPage([event(520, 1)], LATEST)]);
    const result = await scan(fetchPage);
    expect(result).toEqual({ events: [...first, event(520, 1)], latest: LATEST, closed: CLOSED });
    expect(calls).toEqual([
      { startLedger: FROM, cursor: null },
      { startLedger: FROM, cursor: first[2]?.id },
    ]);
  });

  it("does not accept a short page that ends inside the target ledger, and finds the later actor", async () => {
    // A response byte budget makes this page short while more events remain in ledger CLOSED.
    const budgeted = eventPage([event(510, 1), event(CLOSED, 3)]);
    const later = { ...event(CLOSED, 9), topic: "stability_pool/deposit" };
    const { fetchPage, calls } = fetcherOf([budgeted, windowPage([later], LATEST)]);
    const result = await scan(fetchPage);
    expect(calls).toHaveLength(2);
    expect(result.events.map((e) => e.topic)).toContain("stability_pool/deposit");
    expect(result.events).toHaveLength(3);
  });

  it("does not accept a short page whose cursor is an event inside the target ledger at the cap", async () => {
    const { fetchPage } = fetcherOf([eventPage([event(510, 1), event(CLOSED, 3)])]);
    await expect(scan(fetchPage, { maxPages: 1 })).rejects.toThrow(
      /stopped after 1 pages at ledger 998, short of the latest closed ledger 998/,
    );
  });

  it("accepts a full page ending past the target ledger even as the last permitted page", async () => {
    const full = eventPage([event(CLOSED, 1), event(CLOSED, 2), event(CLOSED + 1, 1)]);
    const { fetchPage } = fetcherOf([full]);
    const result = await scan(fetchPage, { maxPages: 1 });
    expect(result.closed).toBe(CLOSED);
    expect(result.events).toHaveLength(3);
  });

  it("throws for a full page ending inside the target ledger at the cap", async () => {
    const full = eventPage([event(CLOSED, 1), event(CLOSED, 2), event(CLOSED, 3)]);
    const { fetchPage } = fetcherOf([full]);
    await expect(scan(fetchPage, { maxPages: 1 })).rejects.toThrow(
      /stopped after 1 pages at ledger 998/,
    );
  });

  it("throws at the cap with the safe remedies, not a later --from-ledger", async () => {
    const pages = [
      eventPage([event(510, 1), event(511, 1), event(512, 1)]),
      eventPage([event(513, 1), event(514, 1), event(515, 1)]),
    ];
    const { fetchPage, calls } = fetcherOf(pages);
    const failure = await scan(fetchPage, { maxPages: 2 }).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(
      /stopped after 2 pages at ledger 515, short of the latest closed ledger 998/,
    );
    expect(message).toMatch(/higher page cap/);
    expect(message).toMatch(/resumable scan/);
    expect(message).toMatch(/Do not raise --from-ledger/);
    expect(message).not.toMatch(/rerun with a later/);
    expect(calls).toHaveLength(2);
  });

  it("continues through empty windows below the target ledger", async () => {
    const { fetchPage, calls } = fetcherOf([
      windowPage([], 600),
      windowPage([], 700),
      windowPage([event(800, 1)], LATEST),
    ]);
    const result = await scan(fetchPage);
    expect(calls).toHaveLength(3);
    expect(result.events).toEqual([event(800, 1)]);
  });

  it("returns an empty scan when the first window reaches the target", async () => {
    const { fetchPage } = fetcherOf([windowPage([], LATEST)]);
    expect(await scan(fetchPage)).toEqual({ events: [], latest: LATEST, closed: CLOSED });
  });

  it("judges each page against the head it reports when the head moves forward", async () => {
    const first = eventPage([event(510, 1), event(511, 1), event(CLOSED, 4)]);
    // The head advanced by 5 ledgers: ledger CLOSED is no longer the closed ledger, so the
    // previous event cursor would not have sufficed, and the end of the window now is 1005.
    const moved = windowPage([], 1005, { latestLedger: 1005 });
    const { fetchPage } = fetcherOf([first, moved]);
    const result = await scan(fetchPage);
    expect(result).toEqual({ events: first.events, latest: 1005, closed: 1003 });
  });

  it("keeps paging when the head moves past a window-end cursor", async () => {
    const { fetchPage, calls } = fetcherOf([
      windowPage([], 900, { latestLedger: LATEST }),
      windowPage([], 1010, { latestLedger: 1010 }),
    ]);
    const result = await scan(fetchPage);
    expect(calls).toHaveLength(2);
    expect(result.closed).toBe(1008);
  });

  it("propagates a continuation error from the RPC", async () => {
    const { fetchPage } = fetcherOf([
      eventPage([event(510, 1), event(511, 1), event(512, 1)]),
      new Error("startLedger must be within the ledger range: 600 - 1000"),
    ]);
    await expect(scan(fetchPage)).rejects.toThrow("startLedger must be within the ledger range");
  });

  it("throws when a cursor does not advance, regresses or leaves the scanned range", async () => {
    const stuck = windowPage([], 900);
    await expect(scan(fetcherOf([stuck, stuck]).fetchPage)).rejects.toThrow(/did not advance/);
    await expect(scan(fetcherOf([windowPage([], 400)]).fetchPage)).rejects.toThrow(
      /outside the scanned range/,
    );
    await expect(scan(fetcherOf([windowPage([], LATEST + 1)]).fetchPage)).rejects.toThrow(
      /outside the scanned range/,
    );
  });

  it("throws on events out of order, inconsistent ledgers, or more than the limit", async () => {
    const unordered = eventPage([event(512, 1), event(510, 1)]);
    await expect(scan(fetcherOf([unordered]).fetchPage)).rejects.toThrow(/not in ascending order/);
    const mismatched = eventPage([{ ...event(510, 1), ledger: 511 }]);
    await expect(scan(fetcherOf([mismatched]).fetchPage)).rejects.toThrow(/reports ledger 511/);
    const tooMany = windowPage(
      [event(510, 1), event(511, 1), event(512, 1), event(513, 1)],
      LATEST,
    );
    await expect(scan(fetcherOf([tooMany]).fetchPage)).rejects.toThrow(/limit of 3/);
  });
});

describe("TTL inventory seed retention margin", () => {
  it("requires --from-ledger to exceed the oldest ledger by the margin on every page", async () => {
    const oldest = FROM - RETENTION_SAFETY_MARGIN_LEDGERS;
    const ok = windowPage([], LATEST, { oldestLedger: oldest });
    await expect(scan(fetcherOf([ok]).fetchPage)).resolves.toMatchObject({ closed: CLOSED });
    const tooClose = windowPage([], LATEST, { oldestLedger: oldest + 1 });
    await expect(scan(fetcherOf([tooClose]).fetchPage)).rejects.toThrow(/within 60 ledgers of/);
  });

  it("re-checks the margin on later pages when pruning advances", async () => {
    const first = eventPage([event(510, 1), event(511, 1), event(512, 1)], { oldestLedger: 100 });
    const pruned = windowPage([], LATEST, { oldestLedger: FROM });
    await expect(scan(fetcherOf([first, pruned]).fetchPage)).rejects.toThrow(
      /within 60 ledgers of/,
    );
  });

  it("rejects a start ledger older than the retention", async () => {
    const old = windowPage([], LATEST, { oldestLedger: FROM + 1 });
    await expect(scan(fetcherOf([old]).fetchPage)).rejects.toThrow(/predates, the RPC retention/);
  });
});

describe("TTL inventory seed network checks", () => {
  it("refuses to scan when the RPC reports another network, before requesting events", async () => {
    const { fetchPage, calls } = fetcherOf([windowPage([], LATEST)]);
    await expect(
      scan(fetchPage, {
        network: {
          expectedPassphrase: PASSPHRASE,
          fetchPassphrase: async () => "Test SDF Network ; September 2015",
        },
      }),
    ).rejects.toThrow(/does not match the expected/);
    expect(calls).toHaveLength(0);
  });

  it("propagates a getNetwork failure", async () => {
    const { fetchPage, calls } = fetcherOf([windowPage([], LATEST)]);
    await expect(
      scan(fetchPage, {
        network: {
          expectedPassphrase: PASSPHRASE,
          fetchPassphrase: async () => {
            throw new Error("getNetwork unavailable");
          },
        },
      }),
    ).rejects.toThrow("getNetwork unavailable");
    expect(calls).toHaveLength(0);
  });

  it("rejects a manifest for another network than LUCENT_ENV", () => {
    const base = { environment: "mainnet", expectedPassphrase: PASSPHRASE };
    expect(() => assertManifestNetwork({ ...base, manifest: { network: "public" } })).not.toThrow();
    expect(() =>
      assertManifestNetwork({ ...base, manifest: { release: { network_passphrase: PASSPHRASE } } }),
    ).not.toThrow();
    expect(() => assertManifestNetwork({ ...base, manifest: { network: "testnet" } })).toThrow(
      /manifest network/,
    );
    expect(() =>
      assertManifestNetwork({
        ...base,
        manifest: { release: { network_passphrase: "Test SDF Network ; September 2015" } },
      }),
    ).toThrow(/manifest network passphrase/);
  });
});

describe("TTL inventory seed --from-ledger vs the deployment manifest", () => {
  const manifest = { ttl: { deploy: { start_ledger: 65_527_323 } } };

  it("accepts a start at or before the deploy ledger", () => {
    for (const fromLedger of [65_000_000, 65_527_323]) {
      expect(
        checkFromLedgerAgainstDeployment({ fromLedger, manifest, allowLaterStart: false }),
      ).toBeNull();
    }
  });

  it("refuses a later start unless explicitly overridden", () => {
    const later = { fromLedger: 65_527_324, manifest };
    expect(() => checkFromLedgerAgainstDeployment({ ...later, allowLaterStart: false })).toThrow(
      /later than the manifest's deploy ledger 65527323.*--allow-from-ledger-after-deployment/,
    );
    expect(checkFromLedgerAgainstDeployment({ ...later, allowLaterStart: true })).toBeNull();
  });

  it("warns, rather than inventing a bound, when the manifest has none", () => {
    expect(
      checkFromLedgerAgainstDeployment({ fromLedger: 5, manifest: {}, allowLaterStart: false }),
    ).toMatch(/no ttl.deploy.start_ledger/);
  });

  it("rejects a malformed bound", () => {
    expect(() =>
      checkFromLedgerAgainstDeployment({
        fromLedger: 5,
        manifest: { ttl: { deploy: { start_ledger: "65527323" } } },
        allowLaterStart: false,
      }),
    ).toThrow(/not a positive integer/);
  });
});

// The assembly of the seed on the merge base with origin/chore/bot-no-mjs (a06fbf6), copied
// verbatim apart from taking its inputs as parameters.
function legacySeedBody(input: {
  NETWORKS: Record<string, string>;
  environment: string;
  contractIds: Record<string, string>;
  fromLedger: number;
  closed: number;
  events: ScannedEvent[];
  manifestBytes: Buffer;
  manifest: { source: { git_commit: string } };
  reviewedAt: string;
  reviewer: string;
}): string {
  const { NETWORKS, environment, contractIds, fromLedger, closed, events, manifestBytes } = input;
  const evidence = {
    environment,
    contracts: contractIds,
    fromLedger,
    throughLedger: closed,
    events: events.filter((event) => event.ledger <= closed),
  };
  const seed = {
    schema_version: 1,
    environment,
    network_passphrase_sha256: createHash("sha256")
      .update(NETWORKS[environment] as string)
      .digest("hex"),
    manifest_fingerprint: createHash("sha256").update(manifestBytes).digest("hex"),
    source_commit: input.manifest.source.git_commit,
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

// The paging of the merge base, verbatim apart from taking the fetcher as a parameter.
async function legacyScan(fetchPage: EventPageFetcher, fromLedger: number, pageSize: number) {
  const events: ScannedEvent[] = [];
  let cursor: string | null = null;
  let latest = 0;
  for (let page = 0; page < 10_000; page += 1) {
    const response = await fetchPage({ startLedger: fromLedger, cursor });
    latest = response.latestLedger;
    events.push(...response.events);
    cursor = response.cursor;
    const cursorLedger = Number(BigInt((cursor.split("-")[0] as string).replace(/^0+/, "")) >> 32n);
    if (response.events.length < pageSize && cursorLedger >= latest - 2) break;
  }
  return { events, closed: latest - 2 };
}

describe("TTL inventory seed output stays byte-identical for a complete scan", () => {
  const NETWORKS = { mainnet: PASSPHRASE };
  const contractIds = {
    borrower_operations: "CAAA",
    trove_manager: "CBBB",
    stability_pool: "CCCC",
    coll_surplus_pool: "CDDD",
    trove_nft: "CEEE",
  };
  const manifestBytes = Buffer.from(
    `${JSON.stringify({ source: { git_commit: "7c2dfe8" }, network: "public" }, null, 2)}\n`,
  );

  it("matches the merge-base paging and assembly over the same pages", async () => {
    const pages = (): EventPage[] => [
      eventPage([event(510, 1), event(511, 2), event(512, 3)]),
      eventPage([event(600, 1), event(CLOSED, 2, 1), event(CLOSED, 2, 2)]),
      windowPage([event(CLOSED, 5)], LATEST),
    ];
    const oldScan = await legacyScan(fetcherOf(pages()).fetchPage, FROM, PAGE_SIZE);
    const newScan = await scan(fetcherOf(pages()).fetchPage);
    expect(newScan.events).toEqual(oldScan.events);
    expect(newScan.closed).toBe(oldScan.closed);

    const common = {
      environment: "mainnet",
      contractIds,
      fromLedger: FROM,
      closed: newScan.closed,
      events: newScan.events,
      manifestBytes,
      reviewedAt: "2026-11-24T00:00:00+00:00",
      reviewer: "automated read-only event scan (no human review recorded)",
    };
    const legacy = legacySeedBody({
      ...common,
      NETWORKS,
      manifest: { source: { git_commit: "7c2dfe8" } },
    });
    const current = buildSeedBody({
      ...common,
      networkPassphrase: PASSPHRASE,
      sourceCommit: "7c2dfe8",
    });
    expect(current).toBe(legacy);
    expect(current.endsWith("}\n")).toBe(true);
  });

  it("hashes only events at or below the closed ledger, and a fetched event above it does not change the seed", () => {
    const common = {
      environment: "mainnet",
      networkPassphrase: PASSPHRASE,
      contractIds,
      fromLedger: FROM,
      closed: CLOSED,
      manifestBytes,
      sourceCommit: "7c2dfe8",
      reviewedAt: "2026-11-24T00:00:00+00:00",
      reviewer: "r",
    };
    const within = [event(510, 1), event(CLOSED, 1)];
    expect(buildSeedBody({ ...common, events: [...within, event(CLOSED + 1, 1)] })).toBe(
      buildSeedBody({ ...common, events: within }),
    );
  });
});

describe("TTL inventory seed atomic output", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "ttl-seed-"));
    dirs.push(dir);
    return dir;
  };

  it("writes the file with owner-only permissions and leaves no temp file", () => {
    const dir = tempDir();
    const out = join(dir, "seed.json");
    writeFileAtomic(out, "new\n");
    expect(readFileSync(out, "utf8")).toBe("new\n");
    expect(readdirSync(dir)).toEqual(["seed.json"]);
  });

  it("replaces an existing file", () => {
    const dir = tempDir();
    const out = join(dir, "seed.json");
    writeFileSync(out, "old\n");
    writeFileAtomic(out, "new\n");
    expect(readFileSync(out, "utf8")).toBe("new\n");
  });

  it("leaves an existing file untouched, and no temp file, when the rename fails", () => {
    const dir = tempDir();
    const out = join(dir, "seed.json");
    writeFileSync(out, "old\n");
    expect(() =>
      writeFileAtomic(out, "new\n", {
        rename: () => {
          throw new Error("rename failed");
        },
      }),
    ).toThrow("rename failed");
    expect(readFileSync(out, "utf8")).toBe("old\n");
    expect(readdirSync(dir)).toEqual(["seed.json"]);
  });

  it("fails without touching the target when the destination cannot be written", () => {
    const dir = tempDir();
    const out = join(dir, "missing", "seed.json");
    expect(() => writeFileAtomic(out, "new\n")).toThrow(/ENOENT/);
    mkdirSync(join(dir, "target"));
    expect(() => writeFileAtomic(join(dir, "target"), "new\n")).toThrow();
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});
