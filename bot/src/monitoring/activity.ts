import type { Category, Check, Collection, MonitorEvent, MonitoringConfig } from "./types.js";

type ObjectValue = Record<string, unknown>;
type IndexerState = {
  fingerprint: string;
  historyMode: string;
  historyStartLedger: number;
  indexedLedger: number;
  discoveryComplete: boolean;
  lastSuccessfulReadAt: string | null;
};
type IndexerCheckpoint = {
  version: 1;
  fingerprint: string;
  historyMode: string;
  historyStartLedger: number;
  monitoringStartLedger: number;
  nextLedger: number;
  window: { upper: number; offset: number } | null;
};
type AccountCheckpoint = { version: 1; cursor: string; ledger: number };

class EvidenceError extends Error {}

const STATE_QUERY = `query MonitoringState {
  indexerState(id: "global") {
    fingerprint historyMode historyStartLedger indexedLedger discoveryComplete lastSuccessfulReadAt
  }
}`;
const EVENTS_QUERY = `query MonitoringEvents($start: Int!, $end: Int!, $first: Int!, $offset: Int!) {
  protocolEvents(filter: { ledger: { greaterThanOrEqualTo: $start, lessThanOrEqualTo: $end } },
    orderBy: [LEDGER_ASC, ID_ASC], first: $first, offset: $offset) {
    nodes { id contract eventKey payload ledger timestamp txHash }
    pageInfo { hasNextPage }
  }
}`;

function object(value: unknown): ObjectValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new EvidenceError("Malformed source response");
  }
  return value as ObjectValue;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new EvidenceError("Invalid source ledger or offset");
  }
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new EvidenceError("Missing source identity");
  }
  return value;
}

function timestamp(value: unknown): string {
  const result = string(value);
  // SubQuery can serialize UTC timestamps without a suffix. Never interpret them in host time.
  const normalized = /(?:Z|[+-]\d{2}:\d{2})$/i.test(result) ? result : `${result}Z`;
  if (!Number.isFinite(Date.parse(normalized))) throw new EvidenceError("Invalid source timestamp");
  return new Date(normalized).toISOString();
}

function hash(value: unknown): string {
  const result = string(value);
  if (!/^[a-fA-F0-9]{64}$/.test(result)) throw new EvidenceError("Invalid transaction identity");
  return result.toLowerCase();
}

function check(
  key: string,
  category: Category,
  status: Check["status"],
  summary: string,
  now: Date,
  evidence: string,
  details: Check["details"] = {},
): Check {
  return { key, category, status, summary, observedAt: now.toISOString(), evidence, details };
}

async function readJson(
  url: string,
  config: MonitoringConfig,
  fetcher: typeof fetch,
  body?: ObjectValue,
): Promise<ObjectValue> {
  const response = await fetcher(url, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
    redirect: "error",
  });
  if (!response.ok) throw new EvidenceError(`Source HTTP ${response.status}`);
  return object(await response.json());
}

async function graphql(
  config: MonitoringConfig,
  fetcher: typeof fetch,
  query: string,
  variables: ObjectValue = {},
): Promise<ObjectValue> {
  const response = await readJson(config.graphqlUrl!, config, fetcher, { query, variables });
  if (
    response.errors !== undefined &&
    (!Array.isArray(response.errors) || response.errors.length > 0)
  ) {
    throw new EvidenceError("Indexer GraphQL errors");
  }
  return object(response.data);
}

function decodeState(value: unknown): IndexerState {
  const state = object(value);
  if (typeof state.discoveryComplete !== "boolean") {
    throw new EvidenceError("Indexer discovery status unavailable");
  }
  return {
    fingerprint: string(state.fingerprint),
    historyMode: string(state.historyMode),
    historyStartLedger: integer(state.historyStartLedger),
    indexedLedger: integer(state.indexedLedger),
    discoveryComplete: state.discoveryComplete,
    lastSuccessfulReadAt:
      state.lastSuccessfulReadAt === null ? null : timestamp(state.lastSuccessfulReadAt),
  };
}

function indexerCheckpoint(raw: string): IndexerCheckpoint {
  const value = object(JSON.parse(raw));
  if (value.version !== 1) throw new EvidenceError("Unsupported indexer checkpoint");
  const window = value.window === null ? null : object(value.window);
  return {
    version: 1,
    fingerprint: string(value.fingerprint),
    historyMode: string(value.historyMode),
    historyStartLedger: integer(value.historyStartLedger),
    monitoringStartLedger: integer(value.monitoringStartLedger),
    nextLedger: integer(value.nextLedger),
    window: window ? { upper: integer(window.upper), offset: integer(window.offset) } : null,
  };
}

/** Exact emitter/topic pairs, derived from Lucent's contractevent declarations. */
function eventRules(config: MonitoringConfig): Map<string, MonitorEvent["category"]> {
  const rules = new Map<string, MonitorEvent["category"]>();
  const add = (
    emitter: string | null | undefined,
    keys: string[],
    category: MonitorEvent["category"] = "admin",
  ) => {
    if (emitter) for (const key of keys) rules.set(`${emitter}:${key}`, category);
  };
  add(config.deployment.collateralRegistry, [
    "registry/initialized",
    "admin/proposed",
    "admin/transferred",
    "factory/set",
    "branch/proposed",
    "branch/canceled",
    "branch/activated",
    "minting/guardian_changed",
    "minting/branch_paused",
    "minting/branch_unpaused",
    "minting/pause_all_batch",
    "minting/unpause_all_batch",
  ]);
  add(config.deployment.collateralRegistry, ["redemption/registry"], "redemptions");
  add(config.deployment.branchRegistrationCoordinator, [
    "coordinator/initialized",
    "branch/proposed",
    "branch/executed",
  ]);
  const upgrades = ["upgrade/propose", "upgrade/cancel", "upgrade/execute"];
  add(config.deployment.collateralRegistry, upgrades);
  add(config.deployment.branchRegistrationCoordinator, upgrades);
  for (const branch of config.deployment.branches) {
    const c = branch.contracts;
    for (const address of Object.values(c)) add(address, upgrades);
    add(c.branchManager, [
      "branch_manager/initialized",
      "branch_manager/roles_bound",
      "risk/proposed",
      "risk/executed",
      "risk/cancelled",
      "branch/shutdown",
      "branch/price_feed_failure",
      "branch/oracle_failure",
      "minting/pause_changed",
      "minting/guardian_changed",
      "minting/bootstrap_complete",
    ]);
    add(c.branchManager, ["liquidation/batch"], "liquidations");
    add(c.branchManager, ["redemption/processed"], "redemptions");
    add(c.priceFeed, ["price_feed/initialized", "price_feed/branch_bound"]);
    add(c.troveManager, ["trove_manager/initialized", "trove_manager/roles_bound"]);
    add(c.troveNft, [
      "trove_nft/initialized",
      "trove_nft/roles_bound",
      "trove_nft/renderer_updated",
    ]);
    add(c.borrowerOperations, ["borrower_operations/initialized", "borrower_operations/bound"]);
    add(c.activePool, [
      "active_pool/initialized",
      "active_pool/roles_bound",
      "active_pool/shutdown",
    ]);
    add(c.defaultPool, ["default_pool/initialized", "default_pool/roles_bound"]);
    add(c.collateralSurplusPool, ["surplus/initialized", "surplus/roles"]);
    add(c.stabilityPool, ["stability_pool/initialized", "stability_pool/roles_bound"]);
  }
  return rules;
}

async function collectIndexer(
  config: MonitoringConfig,
  checkpoints: Record<string, string>,
  latestLedger: number | null,
  clock: () => Date,
  fetcher: typeof fetch,
): Promise<Collection> {
  let now = clock();
  const result: Collection = { checks: [], events: [], checkpoints: {} };
  const coverage = (
    status: Check["status"],
    summary: string,
    evidence: string,
    details: Check["details"] = {},
  ) => {
    for (const category of ["admin", "redemptions", "liquidations"] as const) {
      result.checks.push(
        check(`events:${category}`, category, status, summary, now, evidence, details),
      );
    }
  };
  if (!config.graphqlUrl) {
    result.checks.push(
      check(
        "indexer",
        "indexer",
        "unknown",
        "Indexer endpoint is not configured",
        now,
        "unconfigured",
      ),
    );
    coverage("unknown", "Protocol event coverage is not configured", "unconfigured");
    return result;
  }
  try {
    const state = decodeState((await graphql(config, fetcher, STATE_QUERY)).indexerState);
    now = clock();
    const evidence = `${state.fingerprint}:${state.indexedLedger}:${state.lastSuccessfulReadAt}`;
    if (config.indexerFingerprint !== null && config.indexerFingerprint !== state.fingerprint) {
      throw new EvidenceError(
        "Indexer fingerprint does not match the configured deployment identity",
      );
    }
    const lag = latestLedger === null ? null : latestLedger - state.indexedLedger;
    const age =
      state.lastSuccessfulReadAt === null
        ? null
        : now.getTime() - Date.parse(state.lastSuccessfulReadAt);
    const status =
      config.indexerFingerprint === null || lag === null || age === null
        ? "unknown"
        : lag < -config.maxRpcLagLedgers || age < -30_000
          ? "unknown"
          : lag > config.maxIndexerLagLedgers || age > config.maxObservationAgeMs
            ? "critical"
            : !state.discoveryComplete
              ? "warning"
              : "ok";
    result.checks.push(
      check(
        "indexer",
        "indexer",
        status,
        config.indexerFingerprint === null
          ? "Indexer identity is unverified; configure its reviewed fingerprint"
          : "Indexer completed-ledger lag and observation freshness",
        now,
        evidence,
        {
          indexedLedger: state.indexedLedger,
          rpcLedger: latestLedger,
          lagLedgers: lag,
          observationAgeMs: age,
          discoveryComplete: state.discoveryComplete,
          historyMode: state.historyMode,
          historyStartLedger: state.historyStartLedger,
          monitoringStartLedger: config.eventStartLedger ?? state.indexedLedger,
        },
      ),
    );
    const saved = checkpoints["indexer:events"];
    const cursor = saved
      ? indexerCheckpoint(saved)
      : {
          version: 1 as const,
          fingerprint: state.fingerprint,
          historyMode: state.historyMode,
          historyStartLedger: state.historyStartLedger,
          monitoringStartLedger: config.eventStartLedger ?? state.indexedLedger,
          nextLedger: config.eventStartLedger ?? state.indexedLedger,
          window: null,
        };
    if (
      cursor.fingerprint !== state.fingerprint ||
      cursor.historyMode !== state.historyMode ||
      cursor.historyStartLedger !== state.historyStartLedger
    ) {
      throw new EvidenceError(
        "Indexer fingerprint or history changed; retained checkpoint requires operator reconciliation",
      );
    }
    if (cursor.nextLedger < state.historyStartLedger) {
      throw new EvidenceError(
        "Indexer retained history starts after the event checkpoint; event coverage has a gap",
      );
    }
    if (
      cursor.nextLedger > state.indexedLedger + 1 ||
      (cursor.window && cursor.window.upper > state.indexedLedger)
    ) {
      throw new EvidenceError("Indexer completed ledger moved behind the checkpoint");
    }
    if (cursor.window && cursor.window.upper < cursor.nextLedger) {
      throw new EvidenceError("Invalid indexer checkpoint window");
    }
    const rules = eventRules(config);
    const window = cursor.window ?? { upper: state.indexedLedger, offset: 0 };
    let complete = cursor.nextLedger > window.upper;
    let last: { ledger: number; id: string } | null = null;
    for (let page = 0; page < config.maxPages && !complete; page += 1) {
      const data = await graphql(config, fetcher, EVENTS_QUERY, {
        start: cursor.nextLedger,
        end: window.upper,
        first: config.pageSize,
        offset: window.offset,
      });
      const connection = object(data.protocolEvents);
      if (!Array.isArray(connection.nodes) || connection.nodes.length > config.pageSize) {
        throw new EvidenceError("Malformed event page");
      }
      const pageInfo = object(connection.pageInfo);
      if (
        typeof pageInfo.hasNextPage !== "boolean" ||
        (connection.nodes.length === 0 && pageInfo.hasNextPage)
      ) {
        throw new EvidenceError("Invalid event pagination");
      }
      for (const raw of connection.nodes) {
        const event = object(raw);
        const id = string(event.id);
        const ledger = integer(event.ledger);
        if (
          ledger < cursor.nextLedger ||
          ledger > window.upper ||
          (last && (ledger < last.ledger || (ledger === last.ledger && id <= last.id)))
        ) {
          throw new EvidenceError(
            "Event page is outside its fixed ledger window or stable ordering",
          );
        }
        last = { ledger, id };
        const contract = string(event.contract);
        const key = string(event.eventKey);
        const category = rules.get(`${contract}:${key}`);
        if (!category) continue;
        result.events.push({
          id: `indexer:${state.fingerprint}:${id}`,
          category,
          severity: "info",
          summary: `Lucent ${key}`,
          observedAt: timestamp(event.timestamp),
          details: {
            contract,
            eventKey: key,
            ledger,
            transactionHash: hash(event.txHash),
            payload: string(event.payload).slice(0, 1500),
          },
        });
      }
      window.offset += connection.nodes.length;
      complete = !pageInfo.hasNextPage;
    }
    cursor.nextLedger = complete ? window.upper + 1 : cursor.nextLedger;
    cursor.window = complete ? null : window;
    result.checkpoints["indexer:events"] = JSON.stringify(cursor);
    now = clock();
    coverage(
      complete && window.upper === state.indexedLedger ? status : "warning",
      complete
        ? "Protocol events scanned through a completed indexer ledger"
        : "Protocol event backlog is being paginated",
      evidence,
      {
        historyStartLedger: state.historyStartLedger,
        historyMode: state.historyMode,
        monitoringStartLedger: cursor.monitoringStartLedger,
        scannedThroughLedger: complete ? window.upper : null,
        pendingWindowUpperLedger: complete ? null : window.upper,
        partialHistory:
          state.historyMode !== "fullReplay" ||
          cursor.monitoringStartLedger > state.historyStartLedger,
      },
    );
  } catch (error) {
    now = clock();
    result.events = [];
    result.checkpoints = {};
    const reason =
      error instanceof EvidenceError
        ? error.message
        : "Indexer read or checkpoint validation failed";
    if (!result.checks.some((item) => item.category === "indexer")) {
      result.checks.push(check("indexer", "indexer", "unknown", reason, now, "unavailable"));
    }
    coverage("unknown", reason, "unavailable");
  }
  return result;
}

function accountCheckpoint(raw: string): AccountCheckpoint {
  const value = object(JSON.parse(raw));
  if (value.version !== 1 || typeof value.cursor !== "string" || !/^\d+$/.test(value.cursor)) {
    throw new EvidenceError("Invalid watched-account checkpoint");
  }
  return { version: 1, cursor: value.cursor, ledger: integer(value.ledger) };
}

function accountUrl(base: string, account: string, limit: number, cursor: string | null): string {
  const url = new URL(
    `${base.replace(/\/$/, "")}/accounts/${encodeURIComponent(account)}/transactions`,
  );
  url.searchParams.set("include_failed", "true");
  url.searchParams.set("order", cursor === null ? "desc" : "asc");
  url.searchParams.set("limit", String(limit));
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  return url.toString();
}

function records(body: ObjectValue): unknown[] {
  const rows = object(body._embedded).records;
  if (!Array.isArray(rows)) throw new EvidenceError("Malformed watched-account transaction page");
  return rows;
}

async function collectTransactions(
  config: MonitoringConfig,
  checkpoints: Record<string, string>,
  latestLedger: number | null,
  clock: () => Date,
  fetcher: typeof fetch,
): Promise<Collection> {
  let now = clock();
  const result: Collection = { checks: [], events: [], checkpoints: {} };
  const base = config.deployment.horizonUrl;
  if (!base || config.watchedAccounts.length === 0) {
    const missing = [];
    if (!base) missing.push("a Horizon endpoint");
    if (!config.watchedAccounts.length) missing.push("watched accounts");
    result.checks.push(
      check(
        "transactions",
        "transactions",
        "unknown",
        `Failed-transaction coverage needs ${missing.join(" and ")}`,
        now,
        "unconfigured",
        { horizonConfigured: Boolean(base), watchedAccountCount: config.watchedAccounts.length },
      ),
    );
    return result;
  }
  let horizonLedger: number;
  let historyStart: number;
  let sourceStatus: Check["status"];
  try {
    const root = await readJson(base, config, fetcher);
    now = clock();
    if (root.network_passphrase !== config.deployment.networkPassphrase)
      throw new EvidenceError("Horizon network identity does not match the deployment");
    horizonLedger = integer(root.history_latest_ledger);
    historyStart = integer(root.history_elder_ledger);
    const lag = latestLedger === null ? null : latestLedger - horizonLedger;
    sourceStatus =
      lag === null || lag < -config.maxRpcLagLedgers
        ? "unknown"
        : lag > config.maxIndexerLagLedgers
          ? "critical"
          : "ok";
    result.checks.push(
      check(
        "transactions",
        "transactions",
        sourceStatus,
        "Horizon confirmed-transaction history lag",
        now,
        `horizon:${horizonLedger}`,
        {
          horizonLedger,
          rpcLedger: latestLedger,
          lagLedgers: lag,
          historyStartLedger: historyStart,
        },
      ),
    );
  } catch (error) {
    now = clock();
    result.checks.push(
      check(
        "transactions",
        "transactions",
        "unknown",
        error instanceof EvidenceError ? error.message : "Horizon identity read failed",
        now,
        "unavailable",
      ),
    );
    return result;
  }
  for (const account of config.watchedAccounts) {
    const key = `horizon:${account}`;
    const events: MonitorEvent[] = [];
    try {
      const saved = checkpoints[key];
      let cursor = saved ? accountCheckpoint(saved) : null;
      if (!cursor && config.eventStartLedger === null) {
        const latest = records(await readJson(accountUrl(base, account, 1, null), config, fetcher));
        const first = latest[0] === undefined ? null : object(latest[0]);
        cursor = {
          version: 1,
          cursor: first ? string(first.paging_token) : "0",
          ledger: horizonLedger,
        };
        if (!/^\d+$/.test(cursor.cursor)) throw new EvidenceError("Invalid Horizon paging token");
        result.checkpoints[key] = JSON.stringify(cursor);
        now = clock();
        result.checks.push(
          check(
            key,
            "transactions",
            sourceStatus,
            "Watched-account transaction baseline established; earlier history is excluded",
            now,
            `${account}:${cursor.cursor}:${horizonLedger}`,
            { account, baselineLedger: horizonLedger },
          ),
        );
        continue;
      }
      cursor ??= { version: 1, cursor: "0", ledger: config.eventStartLedger ?? horizonLedger };
      if (
        (!saved && config.eventStartLedger !== null && config.eventStartLedger < historyStart) ||
        cursor.ledger < historyStart - 1 ||
        cursor.ledger > horizonLedger
      ) {
        throw new EvidenceError(
          "Horizon retained history or ledger moved past the watched-account checkpoint",
        );
      }
      let complete = false;
      for (let page = 0; page < config.maxPages && !complete; page += 1) {
        const rows = records(
          await readJson(
            accountUrl(base, account, config.pageSize, cursor.cursor),
            config,
            fetcher,
          ),
        );
        if (rows.length > config.pageSize)
          throw new EvidenceError("Oversized Horizon transaction page");
        for (const raw of rows) {
          const tx = object(raw);
          const paging = string(tx.paging_token);
          const ledger = integer(tx.ledger);
          if (
            !/^\d+$/.test(paging) ||
            BigInt(paging) <= BigInt(cursor.cursor) ||
            typeof tx.successful !== "boolean"
          ) {
            throw new EvidenceError("Invalid or unordered Horizon transaction evidence");
          }
          // Transactions newer than the Horizon head observed for this cycle belong to the next cycle.
          if (ledger > horizonLedger) {
            complete = true;
            break;
          }
          if (!tx.successful && ledger >= (config.eventStartLedger ?? 0)) {
            const transactionHash = hash(tx.hash);
            events.push({
              id: `failed:${config.deployment.networkName}:${transactionHash}`,
              category: "transactions",
              severity: "warning",
              summary: "Confirmed failed transaction involving a watched account",
              observedAt: timestamp(tx.created_at),
              details: {
                transactionHash,
                ledger,
                account,
                feeCharged: typeof tx.fee_charged === "string" ? tx.fee_charged : null,
              },
            });
          }
          cursor.cursor = paging;
          cursor.ledger = Math.max(cursor.ledger, ledger);
        }
        complete ||= rows.length < config.pageSize;
      }
      if (complete) cursor.ledger = horizonLedger;
      result.events.push(...events);
      result.checkpoints[key] = JSON.stringify(cursor);
      now = clock();
      result.checks.push(
        check(
          key,
          "transactions",
          complete ? sourceStatus : sourceStatus === "critical" ? "critical" : "warning",
          complete
            ? "Watched-account confirmed transactions scanned"
            : "Watched-account transaction backlog is being paginated",
          now,
          `${account}:${cursor.cursor}:${horizonLedger}`,
          {
            account,
            scannedThroughLedger: complete ? cursor.ledger : null,
            historyStartLedger: historyStart,
            watchScope: "configured account only",
          },
        ),
      );
    } catch (error) {
      now = clock();
      result.checks.push(
        check(
          key,
          "transactions",
          "unknown",
          error instanceof EvidenceError
            ? error.message
            : "Watched-account transaction read or checkpoint validation failed",
          now,
          "unavailable",
          { account },
        ),
      );
    }
  }
  return result;
}

/** Query endpoints only. Callers must commit returned events and checkpoints atomically. */
export async function collectActivity(
  config: MonitoringConfig,
  checkpoints: Record<string, string>,
  latestLedger: number | null,
  now?: Date,
  fetcher: typeof fetch = fetch,
): Promise<Collection> {
  // An explicit Date freezes fixture time; production evaluates freshness after each source read.
  const clock = () => now ?? new Date();
  const results = await Promise.all([
    collectIndexer(config, checkpoints, latestLedger, clock, fetcher),
    collectTransactions(config, checkpoints, latestLedger, clock, fetcher),
  ]);
  return {
    checks: results.flatMap((result) => result.checks),
    events: results.flatMap((result) => result.events),
    checkpoints: Object.assign({}, ...results.map((result) => result.checkpoints)),
  };
}
