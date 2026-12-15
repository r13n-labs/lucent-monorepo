import { describe, expect, it, vi } from "vitest";

import { collectActivity } from "../src/monitoring/activity.js";
import type { MonitoringConfig } from "../src/monitoring/types.js";

const now = new Date("2026-11-22T12:00:00Z");
const fingerprint = "a".repeat(64);
const transactionHash = "b".repeat(64);

function config(overrides: Partial<MonitoringConfig> = {}): MonitoringConfig {
  return {
    deployment: {
      schemaVersion: 10,
      environment: "testnet",
      manifestPath: "fixture",
      manifestFingerprint: "fixture",
      sourceCommit: null,
      networkName: "testnet",
      networkPassphrase: "Test Network",
      rpcUrls: [],
      submitRpcUrl: "",
      horizonUrl: "https://horizon.example.test",
      collateralRegistry: "registry",
      nativeXlmSac: "xlm",
      starUsd: { sac: "star", code: "STAR", issuer: null, decimals: 7 },
      branches: [
        {
          id: "xlm",
          name: "XLM",
          collateralSymbol: "XLM",
          collateralSac: "xlm",
          collateralDecimals: 7,
          debtDecimals: 7,
          artifactHashes: {},
          sourceCommit: null,
          initialEventLedger: null,
          maxLiquidationBatch: 6,
          contracts: {
            branchManager: "branch",
            troveManager: "trove",
            sortedTroves: "sorted",
            priceFeed: "price",
            activePool: "active",
            defaultPool: "default",
            collateralSurplusPool: "surplus",
            stabilityPool: "stability",
            borrowerOperations: "borrower",
            collateralRegistry: "registry",
            starUsdController: "controller",
            troveNft: "nft",
          },
        },
      ],
    },
    viewerPublicKey: "unused",
    rpcHeaders: {},
    graphqlUrl: "https://indexer.example.test/graphql",
    indexerFingerprint: fingerprint,
    bots: [],
    watchedAccounts: [],
    dataPath: "unused",
    host: "127.0.0.1",
    port: 3003,
    pollIntervalMs: 30_000,
    requestTimeoutMs: 1000,
    maxLedgerAgeSeconds: 60,
    maxRpcLagLedgers: 5,
    maxIndexerLagLedgers: 10,
    maxObservationAgeMs: 300_000,
    oracleWarningAgeSeconds: 120,
    debtCapWarningBps: 9000,
    minimumSpCoverageBps: 1000,
    pageSize: 2,
    maxPages: 10,
    eventStartLedger: 90,
    warningDwellMs: 0,
    recoveryDwellMs: 60_000,
    reminderMs: 60_000,
    telegram: null,
    ...overrides,
  };
}

function state(overrides: Record<string, unknown> = {}) {
  return {
    fingerprint,
    historyMode: "fullReplay",
    historyStartLedger: 1,
    indexedLedger: 100,
    discoveryComplete: true,
    lastSuccessfulReadAt: now.toISOString(),
    ...overrides,
  };
}

function event(id: string, ledger: number, eventKey = "redemption/processed", contract = "branch") {
  return {
    id,
    ledger,
    eventKey,
    contract,
    payload: '{"value":{"amount":"10000000"}}',
    timestamp: now.toISOString(),
    txHash: transactionHash,
  };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function indexerFetch(pages: ReturnType<typeof event>[][], sourceState = state()) {
  const variables: Record<string, number>[] = [];
  const fetcher = vi.fn(
    async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, number>;
      };
      if (body.query.includes("MonitoringState"))
        return json({ data: { indexerState: sourceState } });
      variables.push(body.variables);
      const page = pages[variables.length - 1];
      if (!page) throw new Error("provider URL token-secret must not leak");
      return json({
        data: {
          protocolEvents: {
            nodes: page,
            pageInfo: { hasNextPage: variables.length < pages.length },
          },
        },
      });
    },
  );
  return { fetcher: fetcher as typeof fetch, variables };
}

describe("internal monitoring activity collectors", () => {
  it("paginates multiple events at the same ledger without skipping boundaries", async () => {
    const source = indexerFetch([
      [event("a", 91), event("b", 91)],
      [event("c", 91), event("d", 92)],
      [],
    ]);
    const result = await collectActivity(config(), {}, 102, now, source.fetcher);
    expect(result.events.map((item) => item.id.split(":").at(-1))).toEqual(["a", "b", "c", "d"]);
    expect(source.variables.map((item) => item.offset)).toEqual([0, 2, 4]);
    expect(source.variables.every((item) => item.start === 90 && item.end === 100)).toBe(true);
    expect(JSON.parse(result.checkpoints["indexer:events"]!)).toMatchObject({
      nextLedger: 101,
      window: null,
    });
  });

  it("retains a fixed window and offset across bounded runs as the indexer advances", async () => {
    const first = indexerFetch([[event("a", 91), event("b", 91)], [event("c", 91)]]);
    const partial = await collectActivity(config({ maxPages: 1 }), {}, 102, now, first.fetcher);
    expect(JSON.parse(partial.checkpoints["indexer:events"]!)).toMatchObject({
      nextLedger: 90,
      window: { upper: 100, offset: 2 },
    });
    const second = indexerFetch([[event("c", 91)]], state({ indexedLedger: 110 }));
    const resumed = await collectActivity(config(), partial.checkpoints, 112, now, second.fetcher);
    expect(second.variables).toEqual([{ start: 90, end: 100, first: 2, offset: 2 }]);
    expect(resumed.events).toHaveLength(1);
    expect(JSON.parse(resumed.checkpoints["indexer:events"]!)).toMatchObject({
      nextLedger: 101,
      window: null,
    });
    expect(resumed.checks.find((item) => item.key === "events:redemptions")?.status).toBe(
      "warning",
    );
  });

  it("rolls back the current batch on a later page failure without consuming events", async () => {
    const source = indexerFetch([[event("a", 91), event("b", 91)], [event("c", 92)]]);
    let calls = 0;
    const fetcher: typeof fetch = async (input, init) => {
      calls += 1;
      if (calls === 3) throw new Error("token-secret provider URL");
      return source.fetcher(input, init);
    };
    const result = await collectActivity(config(), {}, 102, now, fetcher);
    expect(result.events).toEqual([]);
    expect(result.checkpoints).toEqual({});
    expect(result.checks.find((item) => item.key === "events:admin")?.status).toBe("unknown");
    expect(JSON.stringify(result)).not.toContain("token-secret");
  });

  it("refuses changed fingerprints and history instead of silently resetting cursors", async () => {
    const baseline = await collectActivity(config(), {}, 102, now, indexerFetch([[]]).fetcher);
    for (const changed of [
      { fingerprint: "c".repeat(64) },
      { historyMode: "partialHistory" },
      { historyStartLedger: 50 },
    ]) {
      const result = await collectActivity(
        config(),
        baseline.checkpoints,
        102,
        now,
        indexerFetch([[]], state(changed)).fetcher,
      );
      expect(result.checkpoints).toEqual({});
      expect(result.checks.find((item) => item.key === "events:admin")?.status).toBe("unknown");
    }
  });

  it("reports unverified indexer identity and unavailable RPC evidence without claiming health", async () => {
    const result = await collectActivity(
      config({ indexerFingerprint: null }),
      {},
      null,
      now,
      indexerFetch([[]]).fetcher,
    );
    expect(result.checks.find((item) => item.key === "indexer")?.status).toBe("unknown");
    expect(result.checks.find((item) => item.key === "events:admin")?.status).toBe("unknown");
  });

  it("classifies exact event keys only from their configured emitters", async () => {
    const source = indexerFetch([
      [
        event("a", 91, "admin/transferred", "registry"),
        event("b", 91, "admin/transferred", "branch"),
        event("c", 92, "liquidation/batch", "branch"),
        event("d", 92, "liquidation/batch", "foreign"),
        event("e", 93, "redemption/registry", "registry"),
        event("f", 93, "redemption/unknown", "registry"),
      ],
    ]);
    const result = await collectActivity(config({ pageSize: 10 }), {}, 102, now, source.fetcher);
    expect(result.events.map((item) => item.category)).toEqual([
      "admin",
      "liquidations",
      "redemptions",
    ]);
    expect(result.events.every((item) => item.details.transactionHash === transactionHash)).toBe(
      true,
    );
  });

  it("rejects an unavailable historical origin and out-of-order event pages", async () => {
    const gap = await collectActivity(
      config({ eventStartLedger: 5 }),
      {},
      102,
      now,
      indexerFetch([[]], state({ historyStartLedger: 10 })).fetcher,
    );
    expect(gap.checkpoints).toEqual({});
    expect(gap.checks.find((item) => item.key === "events:admin")?.summary).toContain("gap");
    const ordering = await collectActivity(
      config(),
      {},
      102,
      now,
      indexerFetch([[event("b", 91), event("a", 91)]]).fetcher,
    );
    expect(ordering.events).toEqual([]);
    expect(ordering.checkpoints).toEqual({});
  });

  it.each([
    { horizon: true, accounts: 0, missing: "watched accounts" },
    { horizon: false, accounts: 1, missing: "a Horizon endpoint" },
    { horizon: false, accounts: 0, missing: "a Horizon endpoint and watched accounts" },
  ])(
    "reports only missing transaction inputs ($missing)",
    async ({ horizon, accounts, missing }) => {
      const input = config({ graphqlUrl: null, watchedAccounts: accounts ? ["G_WATCH"] : [] });
      if (!horizon) input.deployment.horizonUrl = null;
      const result = await collectActivity(input, {}, 102, now, async () => {
        throw new Error("unconfigured watcher must not make network requests");
      });
      expect(result.checks.find((item) => item.key === "transactions")).toMatchObject({
        status: "unknown",
        evidence: "unconfigured",
        summary: `Failed-transaction coverage needs ${missing}`,
        details: { horizonConfigured: horizon, watchedAccountCount: accounts },
      });
      expect(result.events).toEqual([]);
    },
  );

  it("collects confirmed failures from watched accounts with include_failed and durable paging tokens", async () => {
    const requests: URL[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname === "/")
        return json({
          network_passphrase: "Test Network",
          history_latest_ledger: 100,
          history_elder_ledger: 1,
        });
      const rows =
        url.searchParams.get("cursor") === "0"
          ? [
              { paging_token: "9100", ledger: 91, successful: true },
              {
                paging_token: "9200",
                ledger: 92,
                successful: false,
                hash: transactionHash,
                created_at: now.toISOString(),
                fee_charged: "100",
              },
            ]
          : [];
      return json({ _embedded: { records: rows } });
    };
    const result = await collectActivity(
      config({ graphqlUrl: null, watchedAccounts: ["G_WATCH"] }),
      {},
      102,
      now,
      fetcher,
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      category: "transactions",
      details: { account: "G_WATCH", transactionHash, ledger: 92 },
    });
    expect(
      requests.slice(1).every((url) => url.searchParams.get("include_failed") === "true"),
    ).toBe(true);
    expect(JSON.parse(result.checkpoints["horizon:G_WATCH"]!)).toMatchObject({
      cursor: "9200",
      ledger: 100,
    });
  });

  it("rejects wrong Horizon network identity before reading any account history", async () => {
    const fetcher = vi.fn(async () =>
      json({
        network_passphrase: "Wrong Network",
        history_latest_ledger: 100,
        history_elder_ledger: 1,
      }),
    );
    const result = await collectActivity(
      config({ graphqlUrl: null, watchedAccounts: ["G_WATCH"] }),
      {},
      102,
      now,
      fetcher,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.events).toEqual([]);
    expect(result.checkpoints).toEqual({});
    expect(result.checks.find((item) => item.key === "transactions")?.summary).toContain(
      "identity",
    );
  });

  it("retains the baseline origin across restarts and explicitly reports excluded history", async () => {
    const configured = config({ eventStartLedger: null });
    const first = await collectActivity(configured, {}, 102, now, indexerFetch([[]]).fetcher);
    expect(JSON.parse(first.checkpoints["indexer:events"]!)).toMatchObject({
      monitoringStartLedger: 100,
      nextLedger: 101,
    });
    const second = await collectActivity(
      configured,
      first.checkpoints,
      104,
      now,
      indexerFetch([[]], state({ indexedLedger: 102 })).fetcher,
    );
    expect(second.checks.find((item) => item.key === "events:admin")?.details).toMatchObject({
      monitoringStartLedger: 100,
      partialHistory: true,
      scannedThroughLedger: 102,
    });
  });

  it("normalizes suffix-free SubQuery UTC timestamps and accepts empty GraphQL errors", async () => {
    const priorTimezone = process.env.TZ;
    process.env.TZ = "America/Vancouver";
    try {
      const row = { ...event("a", 91), timestamp: "2026-11-22T12:00:00" };
      const source = indexerFetch([[row]], state({ lastSuccessfulReadAt: "2026-11-22T12:00:00" }));
      const fetcher: typeof fetch = async (input, init) => {
        const body = await (await source.fetcher(input, init)).json();
        return json({ ...body, errors: [] });
      };
      const result = await collectActivity(config(), {}, 102, now, fetcher);
      expect(result.checks.find((item) => item.key === "indexer")?.details.observationAgeMs).toBe(
        0,
      );
      expect(result.events[0]?.observedAt).toBe(now.toISOString());
      expect(result.checks.find((item) => item.key === "indexer")?.status).toBe("ok");
    } finally {
      if (priorTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = priorTimezone;
    }
  });

  it("establishes Horizon current-history baseline without replaying earlier failures", async () => {
    const requests: URL[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname === "/")
        return json({
          network_passphrase: "Test Network",
          history_latest_ledger: 100,
          history_elder_ledger: 50,
        });
      return json({
        _embedded: {
          records: [
            {
              paging_token: "9900",
              ledger: 99,
              successful: false,
              hash: transactionHash,
              created_at: now.toISOString(),
            },
          ],
        },
      });
    };
    const result = await collectActivity(
      config({ graphqlUrl: null, watchedAccounts: ["G_WATCH"], eventStartLedger: null }),
      {},
      102,
      now,
      fetcher,
    );
    expect(result.events).toEqual([]);
    expect(requests[1]?.searchParams.get("order")).toBe("desc");
    expect(JSON.parse(result.checkpoints["horizon:G_WATCH"]!)).toMatchObject({
      cursor: "9900",
      ledger: 100,
    });
    expect(result.checks.find((item) => item.key === "horizon:G_WATCH")?.summary).toContain(
      "earlier history is excluded",
    );
  });

  it("fails closed on Horizon history retention gaps", async () => {
    const fetcher = vi.fn(async () =>
      json({
        network_passphrase: "Test Network",
        history_latest_ledger: 100,
        history_elder_ledger: 99,
      }),
    );
    const result = await collectActivity(
      config({ graphqlUrl: null, watchedAccounts: ["G_WATCH"] }),
      {
        "horizon:G_WATCH": JSON.stringify({ version: 1, cursor: "9000", ledger: 90 }),
      },
      102,
      now,
      fetcher,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.checkpoints).toEqual({});
    expect(result.checks.find((item) => item.key === "horizon:G_WATCH")?.status).toBe("unknown");
  });

  it("distinguishes an inclusive backfill origin from an already-scanned checkpoint at the retention boundary", async () => {
    const fetcher: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname === "/")
        return json({
          network_passphrase: "Test Network",
          history_latest_ledger: 100,
          history_elder_ledger: 91,
        });
      return json({ _embedded: { records: [] } });
    };
    const settings = config({
      graphqlUrl: null,
      watchedAccounts: ["G_WATCH"],
      eventStartLedger: 90,
    });
    const backfill = await collectActivity(settings, {}, 100, now, fetcher);
    expect(backfill.checkpoints).toEqual({});
    expect(backfill.checks.find((item) => item.key === "horizon:G_WATCH")?.status).toBe("unknown");
    const resumed = await collectActivity(
      settings,
      {
        "horizon:G_WATCH": JSON.stringify({ version: 1, cursor: "9000", ledger: 90 }),
      },
      100,
      now,
      fetcher,
    );
    expect(resumed.checkpoints["horizon:G_WATCH"]).toBeDefined();
    expect(resumed.checks.find((item) => item.key === "horizon:G_WATCH")?.status).toBe("ok");
  });

  it("keeps bounded Horizon paging progress and reports a stale Horizon head", async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/")
        return json({
          network_passphrase: "Test Network",
          history_latest_ledger: 100,
          history_elder_ledger: 1,
        });
      return json({
        _embedded: {
          records: [
            {
              paging_token: "9100",
              ledger: 91,
              successful: false,
              hash: transactionHash,
              created_at: now.toISOString(),
            },
          ],
        },
      });
    };
    const result = await collectActivity(
      config({ graphqlUrl: null, watchedAccounts: ["G_WATCH"], pageSize: 1, maxPages: 1 }),
      {},
      150,
      now,
      fetcher,
    );
    expect(result.events).toHaveLength(1);
    expect(JSON.parse(result.checkpoints["horizon:G_WATCH"]!)).toMatchObject({
      cursor: "9100",
      ledger: 91,
    });
    expect(result.checks.find((item) => item.key === "transactions")?.status).toBe("critical");
    expect(
      result.checks.find((item) => item.key === "horizon:G_WATCH")?.details.scannedThroughLedger,
    ).toBeNull();
  });

  it("uses new Horizon ledgers as fresh evidence for quiet watched accounts", async () => {
    let head = 100;
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/")
        return json({
          network_passphrase: "Test Network",
          history_latest_ledger: head,
          history_elder_ledger: 1,
        });
      return json({ _embedded: { records: [] } });
    };
    const settings = config({
      graphqlUrl: null,
      watchedAccounts: ["G_WATCH"],
      eventStartLedger: null,
    });
    const baseline = await collectActivity(settings, {}, 100, now, fetcher);
    head = 101;
    const first = await collectActivity(settings, baseline.checkpoints, 101, now, fetcher);
    head = 102;
    const second = await collectActivity(settings, first.checkpoints, 102, now, fetcher);
    const proof = (result: Awaited<ReturnType<typeof collectActivity>>) =>
      result.checks.find((item) => item.key === "horizon:G_WATCH")?.evidence;
    expect(new Set([proof(baseline), proof(first), proof(second)]).size).toBe(3);
    expect(second.events).toEqual([]);
    expect(second.checks.find((item) => item.key === "horizon:G_WATCH")?.status).toBe("ok");
  });

  it("evaluates live source freshness after a slow read rather than at collection start", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const afterRead = new Date(now.getTime() + 60_000);
      const source = indexerFetch([[]], state({ lastSuccessfulReadAt: afterRead.toISOString() }));
      const fetcher: typeof fetch = async (input, init) => {
        vi.setSystemTime(afterRead);
        return source.fetcher(input, init);
      };
      const result = await collectActivity(config(), {}, 102, undefined, fetcher);
      expect(result.checks.find((item) => item.key === "indexer")).toMatchObject({
        status: "ok",
        observedAt: afterRead.toISOString(),
        details: { observationAgeMs: 0 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([3, 5, 6])(
    "allows bounded source progress beyond the earlier RPC head (%i ledgers)",
    async (ahead) => {
      const source = indexerFetch([[]], state({ indexedLedger: 100 + ahead }));
      const fetcher: typeof fetch = async (input, init) => {
        if (String(input).includes("indexer")) return source.fetcher(input, init);
        const url = new URL(String(input));
        if (url.pathname === "/")
          return json({
            network_passphrase: "Test Network",
            history_latest_ledger: 100 + ahead,
            history_elder_ledger: 1,
          });
        return json({ _embedded: { records: [] } });
      };
      const result = await collectActivity(
        config({ watchedAccounts: ["G_WATCH"], maxRpcLagLedgers: 5 }),
        {},
        100,
        now,
        fetcher,
      );
      const expected = ahead <= 5 ? "ok" : "unknown";
      expect(result.checks.find((item) => item.key === "indexer")?.status).toBe(expected);
      expect(result.checks.find((item) => item.key === "transactions")?.status).toBe(expected);
      expect(result.checks.find((item) => item.key === "horizon:G_WATCH")?.status).toBe(expected);
    },
  );

  it("rolls back a failed account page independently of successful event collection", async () => {
    const indexer = indexerFetch([[event("a", 91)]]);
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("indexer")) return indexer.fetcher(input, init);
      const url = new URL(String(input));
      if (url.pathname === "/")
        return json({
          network_passphrase: "Test Network",
          history_latest_ledger: 100,
          history_elder_ledger: 1,
        });
      if (url.searchParams.get("cursor") === "0")
        return json({
          _embedded: {
            records: [
              {
                paging_token: "9100",
                ledger: 91,
                successful: false,
                hash: transactionHash,
                created_at: now.toISOString(),
              },
            ],
          },
        });
      throw new Error("secret-token");
    };
    const result = await collectActivity(
      config({ watchedAccounts: ["G_WATCH"], pageSize: 1 }),
      {},
      102,
      now,
      fetcher,
    );
    expect(result.events.map((item) => item.category)).toEqual(["redemptions"]);
    expect(result.checkpoints["indexer:events"]).toBeDefined();
    expect(result.checkpoints["horizon:G_WATCH"]).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });
});
