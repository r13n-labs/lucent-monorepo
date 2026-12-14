import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import type { NormalizedBranch } from "../shared/config/deployment-types.js";
import type { BotTarget, Check, Collection, MonitoringConfig } from "./types.js";

type RecordValue = Record<string, unknown>;
type RpcHead = { index: number; url: string; ledger: number; closedAt: number };
type ReadValue = { value: unknown; ledger: number };
type Clock = () => Date;
const RATE_SCALE = 100_000_000_000_000n;
const CLOCK_SKEW_MS = 5_000;

function record(value: unknown): RecordValue {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid source response");
  return value as RecordValue;
}

function integer(value: unknown, minimum = 0): number {
  const parsed =
    typeof value === "bigint" || (typeof value === "string" && /^\d+$/.test(value))
      ? Number(value)
      : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < minimum)
    throw new Error("Invalid source number");
  return parsed;
}

function amount(value: unknown): bigint {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error("Invalid source amount");
}

function timestamp(value: unknown): number {
  if (typeof value !== "string") throw new Error("Missing progress timestamp");
  const parsed = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${value}Z`);
  if (!Number.isFinite(parsed)) throw new Error("Invalid progress timestamp");
  return parsed;
}

async function request(
  config: MonitoringConfig,
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ body: unknown; status: number }> {
  const response = await fetcher(url, {
    ...init,
    signal: AbortSignal.timeout(config.requestTimeoutMs),
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok && response.status !== 503) throw new Error("Source request failed");
  return { body: await response.json(), status: response.status };
}

async function rpcCall(
  config: MonitoringConfig,
  fetcher: typeof fetch,
  url: string,
  method: string,
  params: RecordValue = {},
): Promise<RecordValue> {
  const result = await request(config, fetcher, url, {
    method: "POST",
    headers: { ...config.rpcHeaders, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = record(result.body);
  if (result.status !== 200 || body.error || body.id !== 1) throw new Error("RPC response failed");
  return record(body.result);
}

function makeCheck(
  now: Date,
  key: string,
  category: Check["category"],
  status: Check["status"],
  summary: string,
  details: Check["details"] = {},
  evidence = now.toISOString(),
): Check {
  return { key, category, status, summary, details, observedAt: now.toISOString(), evidence };
}

async function probeRpc(
  config: MonitoringConfig,
  clock: Clock,
  fetcher: typeof fetch,
  url: string,
  index: number,
): Promise<{ head?: RpcHead; check: Check }> {
  const key = `rpc:${index}`;
  try {
    const [health, network, latest] = await Promise.all([
      rpcCall(config, fetcher, url, "getHealth"),
      rpcCall(config, fetcher, url, "getNetwork"),
      rpcCall(config, fetcher, url, "getLatestLedger"),
    ]);
    if (network.passphrase !== config.deployment.networkPassphrase) {
      return {
        check: makeCheck(
          clock(),
          key,
          "rpc",
          "critical",
          `RPC ${index + 1} network identity mismatch`,
          { networkVerified: false },
        ),
      };
    }
    if (health.status !== "healthy") throw new Error("RPC unhealthy");
    const ledger = integer(latest.sequence, 1);
    const ledgers = await rpcCall(config, fetcher, url, "getLedgers", {
      startLedger: ledger,
      pagination: { limit: 1 },
    });
    const now = clock();
    const entries = ledgers.ledgers;
    const first = Array.isArray(entries) && entries.length > 0 ? record(entries[0]) : null;
    const closedAt = integer(first?.ledgerCloseTime ?? ledgers.latestLedgerCloseTime, 1);
    const age = now.getTime() / 1_000 - closedAt;
    if (age < -CLOCK_SKEW_MS / 1_000 || age > config.maxLedgerAgeSeconds) {
      return {
        check: makeCheck(
          now,
          key,
          "rpc",
          "critical",
          `RPC ${index + 1} ledger clock is stale or invalid`,
          { latestLedger: ledger, ageSeconds: Math.floor(age), networkVerified: true },
          String(ledger),
        ),
      };
    }
    const head = { index, url, ledger, closedAt };
    return {
      head,
      check: makeCheck(
        now,
        key,
        "rpc",
        "ok",
        `RPC ${index + 1} is healthy`,
        { latestLedger: ledger, ageSeconds: Math.floor(age), networkVerified: true },
        String(ledger),
      ),
    };
  } catch {
    return {
      check: makeCheck(
        clock(),
        key,
        "rpc",
        "critical",
        `RPC ${index + 1} health could not be verified`,
      ),
    };
  }
}

async function readContract(
  config: MonitoringConfig,
  fetcher: typeof fetch,
  head: RpcHead,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<ReadValue> {
  // Simulations never sign or submit. Sequence zero is sufficient for simulation;
  // the configured public viewer must be an existing account on this network.
  const transaction = new TransactionBuilder(new Account(config.viewerPublicKey, "0"), {
    fee: BASE_FEE,
    networkPassphrase: config.deployment.networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(0)
    .build();
  const result = await rpcCall(config, fetcher, head.url, "simulateTransaction", {
    transaction: transaction.toXDR(),
  });
  if (result.error || !Array.isArray(result.results) || result.results.length !== 1)
    throw new Error("Contract read failed");
  const encoded = record(result.results[0]).xdr;
  if (typeof encoded !== "string") throw new Error("Contract result unavailable");
  const value = xdr.ScVal.fromXDR(encoded, "base64");
  if (value.switch().name === "scvError") throw new Error("Contract returned an error");
  const ledger = integer(result.latestLedger, 1);
  if (ledger < head.ledger - config.maxRpcLagLedgers) throw new Error("Contract evidence is stale");
  return { value: scValToNative(value) as unknown, ledger };
}

type OracleSource = {
  oracle: string;
  maxAge: bigint;
  decimals: number;
  asset: xdr.ScVal;
  base: unknown;
};
function sep40Asset(value: unknown): xdr.ScVal {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[1] !== "string")
    throw new Error("Invalid oracle asset");
  if (value[0] === "Other")
    return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(value[1])]);
  if (value[0] === "Stellar")
    return xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Stellar"),
      Address.fromString(value[1]).toScVal(),
    ]);
  throw new Error("Unknown oracle asset");
}
function oracleSource(value: unknown): OracleSource {
  const source = record(value);
  if (typeof source.oracle !== "string") throw new Error("Missing oracle address");
  Address.fromString(source.oracle);
  const maxAge = amount(source.max_age),
    decimals = integer(source.decimals);
  if (maxAge === 0n || decimals > 38) throw new Error("Invalid oracle policy");
  sep40Asset(source.expected_base);
  return {
    oracle: source.oracle,
    maxAge,
    decimals,
    base: source.expected_base,
    asset: sep40Asset(source.query_asset),
  };
}

/** Mainnet's SEP-40 providers have independent age limits; an old but valid
 * RedStone quote must not be judged against Reflector's much shorter heartbeat. */
async function productionOracleChecks(
  config: MonitoringConfig,
  clock: Clock,
  fetcher: typeof fetch,
  head: RpcHead,
  branch: NormalizedBranch,
): Promise<Check[]> {
  const [primaryRead, policyRead, quoteRead] = await Promise.all([
    readContract(config, fetcher, head, branch.contracts.priceFeed, "primary"),
    readContract(config, fetcher, head, branch.contracts.priceFeed, "source_policy"),
    readContract(config, fetcher, head, branch.contracts.priceFeed, "quote_prices"),
  ]);
  const primary = oracleSource(primaryRead.value),
    policy = policyRead.value;
  if (!Array.isArray(policy) || !["Single", "Dual"].includes(String(policy[0])))
    throw new Error("Unknown source policy");
  const secondary = policy[0] === "Dual" ? oracleSource(policy[1]) : null;
  const quote = record(quoteRead.value),
    price = record(quote.price),
    redemption = record(quote.redemption_price);
  if (!Array.isArray(quote.mode) || quote.mode.length !== 1 || typeof quote.mode[0] !== "string")
    throw new Error("Invalid pricing mode");
  const mode = quote.mode[0];
  const allowedModes = secondary
    ? ["PrimaryOnly", "SecondaryOnly", "DualAgreed", "DualDiverged", "Terminal"]
    : ["Single", "Terminal"];
  if (!allowedModes.includes(mode)) throw new Error("Pricing mode does not match source policy");
  const maxAge = secondary && secondary.maxAge > primary.maxAge ? secondary.maxAge : primary.maxAge;
  const current = clock(),
    currentSeconds = BigInt(Math.floor(current.getTime() / 1000));
  const updatedAt = amount(price.updated_at),
    redemptionUpdatedAt = amount(redemption.updated_at);
  const age = currentSeconds - updatedAt,
    redemptionAge = currentSeconds - redemptionUpdatedAt;
  const invalid =
    amount(price.price) === 0n ||
    amount(redemption.price) === 0n ||
    age < -5n ||
    redemptionAge < -5n ||
    age > maxAge ||
    redemptionAge > maxAge;
  const status =
    invalid || mode === "Terminal"
      ? "critical"
      : ["PrimaryOnly", "SecondaryOnly", "DualDiverged"].includes(mode)
        ? "warning"
        : "ok";
  const effective = makeCheck(
    current,
    `oracle:${branch.id}`,
    "oracle",
    status,
    `${branch.name} oracle pricing mode: ${mode}`,
    {
      mode,
      price: String(amount(price.price)),
      updatedAt: String(updatedAt),
      ageSeconds: String(age),
      redemptionPrice: String(amount(redemption.price)),
      maxAgeSeconds: String(maxAge),
      ledger: quoteRead.ledger,
    },
    `${quoteRead.ledger}:${updatedAt}:${mode}`,
  );
  const sources = [
    ["primary", primary],
    ...(secondary ? [["secondary", secondary] as const] : []),
  ] as const;
  const sourceChecks = await Promise.all(
    sources.map(async ([name, source]) => {
      const key = `oracle:${branch.id}:${name}`;
      try {
        const [observation, base, decimals] = await Promise.all([
          readContract(config, fetcher, head, source.oracle, "lastprice", [source.asset]),
          readContract(config, fetcher, head, source.oracle, "base"),
          readContract(config, fetcher, head, source.oracle, "decimals"),
        ]);
        const data = record(observation.value),
          updated = amount(data.timestamp);
        const now = clock(),
          sourceAge = BigInt(Math.floor(now.getTime() / 1000)) - updated;
        const metadataMatches =
          integer(decimals.value) === source.decimals &&
          JSON.stringify(base.value) === JSON.stringify(source.base);
        const ledgers = [
          primaryRead.ledger,
          policyRead.ledger,
          observation.ledger,
          base.ledger,
          decimals.ledger,
        ];
        if (Math.max(...ledgers) - Math.min(...ledgers) > config.maxRpcLagLedgers)
          throw new Error("Oracle evidence spans too many ledgers");
        const warningBps = BigInt(config.oracleSourceWarningBps ?? 8000);
        const sourceStatus =
          !metadataMatches ||
          amount(data.price) === 0n ||
          sourceAge < -5n ||
          sourceAge > source.maxAge
            ? "critical"
            : sourceAge * 10000n >= source.maxAge * warningBps
              ? "warning"
              : "ok";
        return makeCheck(
          now,
          key,
          "oracle",
          sourceStatus,
          `${branch.name} ${name} oracle freshness`,
          {
            oracle: source.oracle,
            updatedAt: String(updated),
            ageSeconds: String(sourceAge),
            maxAgeSeconds: String(source.maxAge),
            warningBps: Number(warningBps),
            metadataMatches,
            ledger: observation.ledger,
          },
          `${observation.ledger}:${updated}`,
        );
      } catch {
        return makeCheck(
          clock(),
          key,
          "oracle",
          "unknown",
          `${branch.name} ${name} oracle evidence is unavailable`,
          { oracle: source.oracle, maxAgeSeconds: String(source.maxAge) },
        );
      }
    }),
  );
  return [effective, ...sourceChecks];
}

async function oracleChecks(
  config: MonitoringConfig,
  clock: Clock,
  fetcher: typeof fetch,
  head: RpcHead | undefined,
  branch: NormalizedBranch,
): Promise<Check[]> {
  const key = `oracle:${branch.id}`;
  if (!head)
    return [
      makeCheck(
        clock(),
        key,
        "oracle",
        "unknown",
        `${branch.name} oracle cannot be read without a verified RPC`,
      ),
    ];
  try {
    if (config.deployment.environment === "mainnet")
      return await productionOracleChecks(config, clock, fetcher, head, branch);
    const [priceRead, maxAgeRead] = await Promise.all([
      readContract(config, fetcher, head, branch.contracts.priceFeed, "price"),
      readContract(config, fetcher, head, branch.contracts.priceFeed, "max_age"),
    ]);
    const now = clock();
    const price = record(priceRead.value);
    const updatedAt = amount(price.updated_at);
    const maxAge = amount(maxAgeRead.value);
    const value = amount(price.price);
    const age = BigInt(Math.floor(now.getTime() / 1_000)) - updatedAt;
    const details = {
      price: String(value),
      updatedAt: String(updatedAt),
      ageSeconds: String(age),
      maxAgeSeconds: String(maxAge),
      ledger: priceRead.ledger,
    };
    if (value <= 0n || maxAge <= 0n || age < -5n || age > maxAge)
      return [
        makeCheck(
          now,
          key,
          "oracle",
          "critical",
          `${branch.name} oracle is stale or invalid`,
          details,
          `${priceRead.ledger}:${updatedAt}`,
        ),
      ];
    const status = age >= BigInt(config.oracleWarningAgeSeconds) ? "warning" : "ok";
    return [
      makeCheck(
        now,
        key,
        "oracle",
        status,
        `${branch.name} oracle ${status === "ok" ? "is fresh" : "is approaching its freshness limit"}`,
        details,
        `${priceRead.ledger}:${updatedAt}`,
      ),
    ];
  } catch {
    // A stale feed may reject price(). Last-good data is evidence of failure,
    // never a healthy fallback quote.
    try {
      const [lastGood, maxAgeRead] = await Promise.all([
        readContract(config, fetcher, head, branch.contracts.priceFeed, "last_good_price"),
        readContract(config, fetcher, head, branch.contracts.priceFeed, "max_age"),
      ]);
      const updatedAt = amount(record(lastGood.value).updated_at);
      return [
        makeCheck(
          clock(),
          key,
          "oracle",
          "critical",
          `${branch.name} oracle quote is unavailable`,
          {
            lastGoodUpdatedAt: String(updatedAt),
            maxAgeSeconds: String(amount(maxAgeRead.value)),
            ledger: lastGood.ledger,
          },
          `${lastGood.ledger}:${updatedAt}`,
        ),
      ];
    } catch {
      return [
        makeCheck(
          clock(),
          key,
          "oracle",
          "unknown",
          `${branch.name} oracle freshness could not be verified`,
        ),
      ];
    }
  }
}

async function riskChecks(
  config: MonitoringConfig,
  clock: Clock,
  fetcher: typeof fetch,
  head: RpcHead | undefined,
  branch: NormalizedBranch,
): Promise<Check[]> {
  const names = ["collateral-ratio", "debt-cap", "sp-coverage", "shutdown", "minting"] as const;
  const unknown = (name: (typeof names)[number]) =>
    makeCheck(
      clock(),
      `risk:${branch.id}:${name}`,
      "risk",
      "unknown",
      `${branch.name} ${name} could not be verified`,
    );
  if (!head) return names.map(unknown);
  const methods = [
    "total_collateral_ratio",
    "risk_parameters",
    "total_debt",
    "shutdown_time",
    "minting_debt_allowed",
    "total_deposits",
  ] as const;
  const results = await Promise.allSettled(
    methods.map((method) =>
      readContract(
        config,
        fetcher,
        head,
        method === "total_deposits"
          ? branch.contracts.stabilityPool
          : branch.contracts.branchManager,
        method,
      ),
    ),
  );
  const read = (index: number): ReadValue => {
    const result = results[index];
    if (result?.status !== "fulfilled") throw new Error("Risk evidence unavailable");
    return result.value;
  };
  const check = (
    name: (typeof names)[number],
    status: Check["status"],
    summary: string,
    details: Check["details"],
    indices: number[],
  ): Check => {
    const ledgers = indices.map((index) => read(index).ledger);
    if (Math.max(...ledgers) - Math.min(...ledgers) > config.maxRpcLagLedgers)
      throw new Error("Risk evidence ledger span too large");
    return makeCheck(
      clock(),
      `risk:${branch.id}:${name}`,
      "risk",
      status,
      `${branch.name} ${summary}`,
      { ...details, ledger: Math.min(...ledgers) },
      ledgers.join(":"),
    );
  };
  return names.map((name) => {
    try {
      if (name === "shutdown") {
        const shutdownAt = amount(read(3).value);
        return check(
          name,
          shutdownAt > 0n ? "critical" : "ok",
          shutdownAt > 0n ? "branch is shut down" : "branch is active",
          { shutdownAt: String(shutdownAt) },
          [3],
        );
      }
      if (name === "minting") {
        const allowed = read(4).value;
        if (typeof allowed !== "boolean") throw new Error("Invalid minting state");
        return check(
          name,
          allowed ? "ok" : "warning",
          allowed ? "debt minting is enabled" : "debt minting is paused or unavailable",
          { mintingDebtAllowed: allowed },
          [4],
        );
      }
      const debt = amount(read(2).value);
      if (name === "sp-coverage") {
        const deposits = amount(read(5).value);
        const coverageBps = debt === 0n ? null : (deposits * 10_000n) / debt;
        return check(
          name,
          coverageBps !== null && coverageBps < BigInt(config.minimumSpCoverageBps)
            ? "warning"
            : "ok",
          "stability pool coverage evaluated",
          {
            debt: String(debt),
            deposits: String(deposits),
            coverageBps: coverageBps === null ? null : String(coverageBps),
            minimumCoverageBps: config.minimumSpCoverageBps,
          },
          [2, 5],
        );
      }
      const risk = record(read(1).value);
      if (name === "debt-cap") {
        const cap = amount(risk.debt_cap);
        if (cap === 0n) throw new Error("Invalid debt cap");
        const utilizationBps = (debt * 10_000n) / cap;
        const status =
          debt > cap
            ? "critical"
            : utilizationBps >= BigInt(config.debtCapWarningBps)
              ? "warning"
              : "ok";
        return check(
          name,
          status,
          "debt cap utilization evaluated",
          {
            debt: String(debt),
            debtCap: String(cap),
            utilizationBps: String(utilizationBps),
            warningBps: config.debtCapWarningBps,
          },
          [1, 2],
        );
      }
      const ratio = amount(read(0).value);
      const critical = amount(risk.critical_collateral_ratio);
      const shutdown = amount(risk.shutdown_collateral_ratio);
      if (critical < RATE_SCALE || shutdown > critical || shutdown === 0n)
        throw new Error("Invalid risk thresholds");
      const status =
        debt === 0n ? "ok" : ratio < shutdown ? "critical" : ratio < critical ? "warning" : "ok";
      return check(
        name,
        status,
        "system collateral ratio evaluated",
        {
          collateralRatio: debt === 0n ? null : String(ratio),
          criticalCollateralRatio: String(critical),
          shutdownCollateralRatio: String(shutdown),
          debt: String(debt),
        },
        [0, 1, 2],
      );
    } catch {
      return unknown(name);
    }
  });
}

async function botChecks(
  config: MonitoringConfig,
  clock: Clock,
  fetcher: typeof fetch,
  head: RpcHead | undefined,
  target: BotTarget,
): Promise<Check[]> {
  const key = `bot:${target.name}`;
  const path = target.kind === "liquidation" ? "/v1/branches" : `/v1/${target.kind}/status`;
  const get = (suffix: string) =>
    request(config, fetcher, `${target.url.replace(/\/$/, "")}${suffix}`, { method: "GET" });
  const results = await Promise.allSettled([get("/health/live"), get("/health/ready"), get(path)]);
  const now = clock();
  const live = results[0];
  try {
    if (
      live?.status !== "fulfilled" ||
      live.value.status !== 200 ||
      record(live.value.body).status !== "live"
    )
      throw new Error("Not live");
  } catch {
    return [makeCheck(now, key, "bots", "critical", `${target.name} is not live`)];
  }
  try {
    const readiness = results[1];
    const progress = results[2];
    if (
      readiness?.status !== "fulfilled" ||
      progress?.status !== "fulfilled" ||
      progress.value.status !== 200
    )
      throw new Error("Bot evidence unavailable");
    const readyBody = record(readiness.value.body);
    if (readyBody.status !== "ready" && readyBody.status !== "not-ready")
      throw new Error("Invalid readiness response");
    const ready = readiness.value.status === 200 && readyBody.status === "ready";
    const data = record(progress.value.body);
    let observed: number;
    let ledger: number;
    let progressing = true;
    if (target.kind === "liquidation") {
      if (!Array.isArray(data.branches)) throw new Error("Missing branches");
      const branches = data.branches.map(record);
      if (new Set(branches.map((branch) => branch.branch)).size !== branches.length)
        throw new Error("Duplicate branch evidence");
      const required = config.deployment.branches.map((branch) =>
        branches.find((item) => item.branch === branch.id),
      );
      if (required.length === 0 || required.some((branch) => !branch))
        throw new Error("Missing branch evidence");
      observed = Math.min(...required.map((branch) => timestamp(branch!.lastReconciledAt)));
      ledger = Math.min(...required.map((branch) => integer(branch!.latestLedger, 1)));
      progressing = required.every((branch) => {
        const branchLedger = integer(branch!.latestLedger, 1);
        const eventLedger = integer(branch!.eventLedger, 1);
        const branchAgeMs = now.getTime() - timestamp(branch!.lastReconciledAt);
        return (
          branch!.ready === true &&
          !branch!.error &&
          typeof branch!.eventCursor === "string" &&
          branch!.eventCursor.length > 0 &&
          branchAgeMs >= -CLOCK_SKEW_MS &&
          branchAgeMs <= target.maxAgeMs &&
          eventLedger >= branchLedger - config.maxIndexerLagLedgers &&
          eventLedger <= branchLedger + config.maxRpcLagLedgers &&
          (!head || branchLedger <= head.ledger + config.maxRpcLagLedgers)
        );
      });
    } else {
      observed = timestamp(data.lastSuccessAt);
      ledger = integer(data.latestLedger, 1);
      progressing = data.running === true && !data.lastError;
    }
    const ageMs = now.getTime() - observed;
    const lag = head ? head.ledger - ledger : null;
    const stale =
      ageMs < -CLOCK_SKEW_MS ||
      ageMs > target.maxAgeMs ||
      (lag !== null && lag < -config.maxRpcLagLedgers);
    const status = stale || !progressing ? "critical" : !ready ? "warning" : "ok";
    return [
      makeCheck(
        now,
        key,
        "bots",
        status,
        `${target.name} ${stale ? "progress is stale" : !progressing ? "progress is unhealthy" : !ready ? "is live but not ready" : "is live and progressing"}`,
        { ready, ledger, progressAgeMs: ageMs, lagLedgers: lag, rpcVerified: Boolean(head) },
        `${ledger}:${observed}`,
      ),
    ];
  } catch {
    return [
      makeCheck(
        now,
        key,
        "bots",
        "unknown",
        `${target.name} is live but progress could not be verified`,
      ),
    ];
  }
}

/** Collect read-only infrastructure, contract and bot evidence; never signs or submits. */
export async function collectHealth(
  config: MonitoringConfig,
  now: Date | undefined = undefined,
  fetcher: typeof fetch = fetch,
  clock: Clock = () => new Date(),
): Promise<Collection> {
  // Explicit dates freeze tests; production timestamps are captured after each
  // source responds so slow requests cannot make valid new evidence look future-dated.
  const observationClock = now === undefined ? clock : () => now;
  const probes = await Promise.all(
    config.deployment.rpcUrls.map((url, index) =>
      probeRpc(config, observationClock, fetcher, url, index),
    ),
  );
  const heads = probes
    .flatMap((probe) => (probe.head ? [probe.head] : []))
    .sort((a, b) => b.ledger - a.ledger);
  const head = heads[0];
  const checks = probes.map((probe) => {
    if (!probe.head || !head) return probe.check;
    const lag = head.ledger - probe.head.ledger;
    return {
      ...probe.check,
      status: lag > config.maxRpcLagLedgers ? ("warning" as const) : probe.check.status,
      summary:
        lag > config.maxRpcLagLedgers
          ? `RPC ${probe.head.index + 1} is behind the verified head`
          : probe.check.summary,
      details: { ...probe.check.details, lagLedgers: lag },
    };
  });
  if (probes.length === 0)
    checks.push(
      makeCheck(
        observationClock(),
        "rpc:coverage",
        "rpc",
        "unknown",
        "No RPC endpoints are configured",
      ),
    );
  const collections = await Promise.all([
    ...config.deployment.branches.flatMap((branch) => [
      oracleChecks(config, observationClock, fetcher, head, branch),
      riskChecks(config, observationClock, fetcher, head, branch),
    ]),
    ...config.bots.map((target) => botChecks(config, observationClock, fetcher, head, target)),
  ]);
  if (config.bots.length === 0)
    checks.push({
      ...makeCheck(
        observationClock(),
        "bot:coverage",
        "bots",
        "unknown",
        "No bot health targets are configured",
      ),
      notify: false,
    });
  return { checks: [...checks, ...collections.flat()], events: [], checkpoints: {} };
}
