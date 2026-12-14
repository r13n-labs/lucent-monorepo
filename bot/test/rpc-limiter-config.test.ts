import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import { mainnetEnv, parseEnvExample } from "./rpc-budget-harness.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

type Keeper = {
  name: string;
  example:
    | "mainnet-liquidation.env.example"
    | "mainnet-redemption.env.example"
    | "mainnet-ttl.env.example";
  prefix: string;
  load: (env: Record<string, string>) => { runtime: { rpcLimiter: unknown } };
  defaults: { maxConcurrency: number; requestsPerSecond: number };
};

const KEEPERS: Keeper[] = [
  {
    name: "liquidation",
    example: "mainnet-liquidation.env.example",
    prefix: "",
    load: loadConfig,
    defaults: { maxConcurrency: 4, requestsPerSecond: 5 },
  },
  {
    name: "redemption",
    example: "mainnet-redemption.env.example",
    prefix: "REDEMPTION_",
    load: loadRedemptionConfig,
    defaults: { maxConcurrency: 4, requestsPerSecond: 3 },
  },
  {
    name: "ttl",
    example: "mainnet-ttl.env.example",
    prefix: "TTL_",
    load: loadTtlConfig,
    defaults: { maxConcurrency: 2, requestsPerSecond: 1 },
  },
];

function env(keeper: Keeper, overrides: Record<string, string | null> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "rpc-limiter-config-"));
  directories.push(directory);
  const values: Record<string, string> = mainnetEnv(keeper.example, join(directory, "k.sqlite"));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete values[key];
    else values[key] = value;
  }
  return values;
}

const VARIABLES = [
  "RPC_MAX_CONCURRENCY",
  "RPC_MAX_REQUESTS_PER_SECOND",
  "RPC_QUEUE_TIMEOUT_MS",
  "RPC_EXECUTION_QUEUE_TIMEOUT_MS",
  "RPC_READ_RETRIES",
] as const;

describe.each(KEEPERS)("$name keeper RPC limiter configuration", (keeper) => {
  const name = (variable: (typeof VARIABLES)[number]) => `${keeper.prefix}${variable}`;

  it("documents every variable in its example file, with the shipped defaults", () => {
    const example = parseEnvExample(keeper.example);
    for (const variable of VARIABLES) expect(example[name(variable)], name(variable)).toBeDefined();
    expect(Number(example[name("RPC_MAX_REQUESTS_PER_SECOND")])).toBe(
      keeper.defaults.requestsPerSecond,
    );
    expect(Number(example[name("RPC_MAX_CONCURRENCY")])).toBe(keeper.defaults.maxConcurrency);
  });

  it("defaults the same when the variables are unset", () => {
    const unset = Object.fromEntries(VARIABLES.map((variable) => [name(variable), null]));
    expect(keeper.load(env(keeper, unset)).runtime.rpcLimiter).toEqual({
      ...keeper.defaults,
      queueTimeoutMs: 15_000,
      executionQueueTimeoutMs: 3_000,
      readRetries: 2,
    });
  });

  it("reads each variable", () => {
    const loaded = keeper.load(
      env(keeper, {
        [name("RPC_MAX_CONCURRENCY")]: "7",
        [name("RPC_MAX_REQUESTS_PER_SECOND")]: "12",
        [name("RPC_QUEUE_TIMEOUT_MS")]: "20000",
        [name("RPC_EXECUTION_QUEUE_TIMEOUT_MS")]: "1500",
        [name("RPC_READ_RETRIES")]: "0",
      }),
    );
    expect(loaded.runtime.rpcLimiter).toEqual({
      maxConcurrency: 7,
      requestsPerSecond: 12,
      queueTimeoutMs: 20_000,
      executionQueueTimeoutMs: 1_500,
      readRetries: 0,
    });
  });

  it("accepts 0 requests per second as 'do not pace' (a private node, a local network)", () => {
    expect(
      keeper.load(env(keeper, { [name("RPC_MAX_REQUESTS_PER_SECOND")]: "0" })).runtime.rpcLimiter,
    ).toMatchObject({ requestsPerSecond: 0 });
  });

  it.each([
    ["RPC_MAX_CONCURRENCY", "0"],
    ["RPC_MAX_CONCURRENCY", "65"],
    ["RPC_MAX_CONCURRENCY", "2.5"],
    ["RPC_MAX_REQUESTS_PER_SECOND", "-1"],
    ["RPC_MAX_REQUESTS_PER_SECOND", "1.5"],
    ["RPC_MAX_REQUESTS_PER_SECOND", "1001"],
    ["RPC_MAX_REQUESTS_PER_SECOND", "fast"],
    ["RPC_QUEUE_TIMEOUT_MS", "99"],
    ["RPC_QUEUE_TIMEOUT_MS", "300001"],
    ["RPC_EXECUTION_QUEUE_TIMEOUT_MS", "50"],
    ["RPC_EXECUTION_QUEUE_TIMEOUT_MS", "10001"],
    ["RPC_READ_RETRIES", "-1"],
    ["RPC_READ_RETRIES", "6"],
  ] as const)("rejects %s=%s at startup", (variable, value) => {
    expect(() => keeper.load(env(keeper, { [name(variable)]: value }))).toThrow();
  });
});

describe("the shipped per-second defaults", () => {
  it("add up to less than a 10 requests/s plan, the smallest common one", () => {
    const total = KEEPERS.reduce((sum, keeper) => sum + keeper.defaults.requestsPerSecond, 0);
    expect(total).toBe(9);
    expect(total).toBeLessThan(10);
  });

  it("let the liquidation keeper refresh 13 simulations well inside a ledger", () => {
    // 15 requests per new ledger (13 simulations, an event poll, a health check) start one per
    // 1/rate seconds: the last one starts (15 - 1) / rate after the first.
    const rate = KEEPERS[0]?.defaults.requestsPerSecond ?? 0;
    const lastStartSeconds = (15 - 1) / rate;
    expect(lastStartSeconds).toBeCloseTo(2.8, 5);
    expect(lastStartSeconds + 1).toBeLessThan(5);
  });
});
