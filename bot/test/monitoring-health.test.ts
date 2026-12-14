import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadMonitoringConfig } from "../src/monitoring/config.js";
import { collectHealth } from "../src/monitoring/health.js";
import type { MonitoringConfig } from "../src/monitoring/types.js";
import { branch } from "./helpers.js";

const now = new Date("2026-11-22T12:00:00Z");
const nowSeconds = BigInt(now.getTime() / 1_000);
const viewer = "GA4RHHEWWFU2KMON4GRN4TQI5G26CSXQQT5WPVSIKUDBSW7X7MF5AIZT";

function config(): MonitoringConfig {
  const result = loadMonitoringConfig({
    VIEWER_PUBLIC_KEY: viewer,
    LUCENT_ENV: "testnet",
    LUCENT_DEPLOYMENT_FILE: "./config/testnet-xlm.json",
    LUCENT_RPC_URLS: "https://rpc.example",
    LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    MONITOR_BOTS_JSON: "[]",
  });
  result.deployment.rpcUrls = ["https://rpc.example"];
  result.deployment.branches = [branch];
  return result;
}

type MockOptions = {
  values?: Record<string, unknown>;
  rejectedMethods?: string[];
  wrongNetwork?: boolean;
  staleRpc?: boolean;
  heads?: Record<string, number>;
  botBody?: Record<string, unknown>;
  botNotReady?: boolean;
  mainnet?: boolean;
  sourceValues?: Record<string, Record<string, unknown>>;
};

function mockFetch(options: MockOptions = {}) {
  const calls: Array<{ url: string; method: string; contractMethod?: string }> = [];
  const values: Record<string, unknown> = {
    price: { price: 20_000_000_000_000n, updated_at: nowSeconds - 20n },
    max_age: 300n,
    last_good_price: { price: 20_000_000_000_000n, updated_at: nowSeconds - 400n },
    total_collateral_ratio: 200_000_000_000_000n,
    risk_parameters: {
      critical_collateral_ratio: 150_000_000_000_000n,
      shutdown_collateral_ratio: 110_000_000_000_000n,
      debt_cap: 1_000_000_000_000n,
    },
    total_debt: 500_000_000_000n,
    shutdown_time: 0n,
    minting_debt_allowed: true,
    total_deposits: 100_000_000_000n,
    ...options.values,
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    expect(init?.redirect).toBe("error");
    expect(init?.credentials).toBe("omit");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (init?.method === "GET") {
      calls.push({ url, method: "GET" });
      if (url.endsWith("/health/live")) return json({ status: "live" });
      if (url.endsWith("/health/ready"))
        return json(
          { status: options.botNotReady ? "not-ready" : "ready", reasons: [] },
          options.botNotReady ? 503 : 200,
        );
      return json(
        options.botBody ?? {
          running: true,
          lastSuccessAt: now.toISOString(),
          latestLedger: "1000",
          lastError: null,
        },
      );
    }
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      params: { transaction: string };
    };
    const call: { url: string; method: string; contractMethod?: string } = {
      url,
      method: body.method,
    };
    calls.push(call);
    const ledger = options.heads?.[url] ?? 1000;
    let result: unknown;
    switch (body.method) {
      case "getHealth":
        result = { status: "healthy" };
        break;
      case "getNetwork":
        result = {
          passphrase: options.wrongNetwork
            ? "Wrong network"
            : options.mainnet
              ? "Public Global Stellar Network ; September 2015"
              : "Test SDF Network ; September 2015",
        };
        break;
      case "getLatestLedger":
        result = { sequence: ledger };
        break;
      case "getLedgers":
        result = {
          latestLedgerCloseTime: Number(nowSeconds) - (options.staleRpc ? 600 : 5),
          ledgers: [],
        };
        break;
      case "simulateTransaction": {
        const envelope = xdr.TransactionEnvelope.fromXDR(body.params.transaction, "base64");
        expect(envelope.v1().signatures()).toHaveLength(0);
        const callArgs = envelope
          .v1()
          .tx()
          .operations()[0]!
          .body()
          .invokeHostFunctionOp()
          .hostFunction()
          .invokeContract();
        const method = callArgs.functionName().toString();
        const contract = Address.fromScAddress(callArgs.contractAddress()).toString();
        if (method === "lastprice") {
          expect(callArgs.args()).toHaveLength(1);
          const asset = callArgs.args()[0]!.vec()!;
          expect(asset[1]!.switch().name).toBe(
            asset[0]!.sym().toString() === "Other" ? "scvSymbol" : "scvAddress",
          );
        }
        call.contractMethod = method;
        if (options.rejectedMethods?.includes(method))
          result = { error: "private RPC provider detail must not be exposed" };
        else
          result = {
            latestLedger: ledger,
            results: [
              {
                xdr: nativeToScVal(
                  options.sourceValues?.[contract]?.[method] ?? values[method],
                ).toXDR("base64"),
              },
            ],
          };
        break;
      }
      default:
        throw new Error(`Unexpected RPC method ${body.method}`);
    }
    return json({ jsonrpc: "2.0", id: 1, result });
  }) as typeof fetch;
  return { fetcher, calls };
}

describe("internal monitoring health collectors", () => {
  const primaryOracle = "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN";
  const secondaryOracle = "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF";
  function mainnetOptions(): MockOptions {
    return {
      mainnet: true,
      values: {
        primary: {
          oracle: primaryOracle,
          decimals: 14,
          max_age: 720n,
          expected_base: ["Other", "USD"],
          query_asset: ["Other", "XLM"],
        },
        source_policy: [
          "Dual",
          {
            oracle: secondaryOracle,
            decimals: 8,
            max_age: 45000n,
            expected_base: ["Other", "USD"],
            query_asset: ["Stellar", "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA"],
          },
        ],
        quote_prices: {
          price: { price: 12_000_000_000_000n, updated_at: nowSeconds - 7200n },
          redemption_price: { price: 12_100_000_000_000n, updated_at: nowSeconds - 30n },
          mode: ["DualAgreed"],
        },
      },
      sourceValues: {
        [primaryOracle]: {
          lastprice: { price: 12_100_000_000_000n, timestamp: nowSeconds - 30n },
          base: ["Other", "USD"],
          decimals: 14,
        },
        [secondaryOracle]: {
          lastprice: { price: 12_000_000n, timestamp: nowSeconds - 7200n },
          base: ["Other", "USD"],
          decimals: 8,
        },
      },
    };
  }
  function mainnetConfig() {
    const setup = config();
    setup.deployment.environment = "mainnet";
    setup.deployment.networkPassphrase = "Public Global Stellar Network ; September 2015";
    return setup;
  }

  it("uses separate mainnet provider age limits without rejecting a valid older RedStone quote", async () => {
    const result = await collectHealth(mainnetConfig(), now, mockFetch(mainnetOptions()).fetcher);
    const checks = result.checks.filter((check) => check.category === "oracle");
    expect(checks).toHaveLength(3);
    expect(checks.every((check) => check.status === "ok")).toBe(true);
    expect(checks.find((check) => check.key.endsWith(":primary"))?.details.maxAgeSeconds).toBe(
      "720",
    );
    expect(checks.find((check) => check.key.endsWith(":secondary"))?.details.maxAgeSeconds).toBe(
      "45000",
    );
  });

  it("reports source degradation and stale primary evidence despite a usable secondary quote", async () => {
    const options = mainnetOptions();
    options.sourceValues![primaryOracle]!.lastprice = {
      price: 12_100_000_000_000n,
      timestamp: nowSeconds - 721n,
    };
    (options.values!.quote_prices as Record<string, unknown>).mode = ["SecondaryOnly"];
    const result = await collectHealth(mainnetConfig(), now, mockFetch(options).fetcher);
    expect(result.checks.find((check) => check.key === "oracle:xlm")?.status).toBe("warning");
    expect(result.checks.find((check) => check.key === "oracle:xlm:primary")?.status).toBe(
      "critical",
    );
    expect(result.checks.find((check) => check.key === "oracle:xlm:secondary")?.status).toBe("ok");
  });

  it("warns near each provider's own age limit and rejects changed metadata", async () => {
    const options = mainnetOptions();
    options.sourceValues![primaryOracle]!.lastprice = {
      price: 12_100_000_000_000n,
      timestamp: nowSeconds - 576n,
    };
    options.sourceValues![secondaryOracle]!.decimals = 9;
    const result = await collectHealth(mainnetConfig(), now, mockFetch(options).fetcher);
    expect(result.checks.find((check) => check.key === "oracle:xlm:primary")?.status).toBe(
      "warning",
    );
    expect(result.checks.find((check) => check.key === "oracle:xlm:secondary")?.status).toBe(
      "critical",
    );
  });

  it("keeps unavailable provider evidence unknown and flags divergent mainnet pricing", async () => {
    const options = mainnetOptions();
    options.rejectedMethods = ["lastprice"];
    (options.values!.quote_prices as Record<string, unknown>).mode = ["DualDiverged"];
    const result = await collectHealth(mainnetConfig(), now, mockFetch(options).fetcher);
    expect(result.checks.find((check) => check.key === "oracle:xlm")?.status).toBe("warning");
    expect(
      result.checks
        .filter((check) => check.key.startsWith("oracle:xlm:"))
        .every((check) => check.status === "unknown"),
    ).toBe(true);
  });

  it("reads fresh RPC, oracle and integer risk evidence using unsigned simulations only", async () => {
    const { fetcher, calls } = mockFetch();
    const collection = await collectHealth(config(), now, fetcher);
    expect(
      collection.checks
        .filter((check) => check.category !== "bots")
        .every((check) => check.status === "ok"),
    ).toBe(true);
    expect(collection.checks.find((check) => check.key === "oracle:xlm")?.details.updatedAt).toBe(
      String(nowSeconds - 20n),
    );
    expect(
      calls.every((call) =>
        [
          "getHealth",
          "getNetwork",
          "getLatestLedger",
          "getLedgers",
          "simulateTransaction",
        ].includes(call.method),
      ),
    ).toBe(true);
    expect(collection.events).toEqual([]);
  });

  it("rejects a healthy RPC on the wrong network without reading contracts", async () => {
    const { fetcher, calls } = mockFetch({ wrongNetwork: true });
    const collection = await collectHealth(config(), now, fetcher);
    expect(collection.checks.find((check) => check.category === "rpc")?.status).toBe("critical");
    expect(collection.checks.find((check) => check.category === "oracle")?.status).toBe("unknown");
    expect(calls.some((call) => call.method === "simulateTransaction")).toBe(false);
  });

  it("rejects stale RPC evidence and compares valid providers against the freshest head", async () => {
    const stale = await collectHealth(config(), now, mockFetch({ staleRpc: true }).fetcher);
    expect(stale.checks.find((check) => check.category === "rpc")?.status).toBe("critical");
    const setup = config();
    setup.deployment.rpcUrls.push("https://lagging.example");
    const collection = await collectHealth(
      setup,
      now,
      mockFetch({ heads: { "https://rpc.example": 1000, "https://lagging.example": 990 } }).fetcher,
    );
    expect(collection.checks.find((check) => check.key === "rpc:1")).toMatchObject({
      status: "warning",
      details: { lagLedgers: 10 },
    });
  });

  it("reports rejected oracle prices as critical while preserving independent risk evidence", async () => {
    const collection = await collectHealth(
      config(),
      now,
      mockFetch({ rejectedMethods: ["price", "total_collateral_ratio"] }).fetcher,
    );
    expect(collection.checks.find((check) => check.category === "oracle")).toMatchObject({
      status: "critical",
      details: { lastGoodUpdatedAt: String(nowSeconds - 400n) },
    });
    expect(
      collection.checks.find((check) => check.key === "risk:xlm:collateral-ratio")?.status,
    ).toBe("unknown");
    expect(collection.checks.find((check) => check.key === "risk:xlm:shutdown")?.status).toBe("ok");
    expect(JSON.stringify(collection)).not.toContain("private RPC");
  });

  it("treats stale and future oracle timestamps as critical", async () => {
    for (const updatedAt of [nowSeconds - 301n, nowSeconds + 30n]) {
      const collection = await collectHealth(
        config(),
        now,
        mockFetch({ values: { price: { price: 1n, updated_at: updatedAt } } }).fetcher,
      );
      expect(collection.checks.find((check) => check.category === "oracle")?.status).toBe(
        "critical",
      );
    }
  });

  it("compares debt caps without floating-point loss and flags shutdown and weak coverage", async () => {
    const cap = 100_000_000_000_000_000_000_000n;
    const collection = await collectHealth(
      config(),
      now,
      mockFetch({
        values: {
          total_debt: cap + 1n,
          risk_parameters: {
            critical_collateral_ratio: 150_000_000_000_000n,
            shutdown_collateral_ratio: 110_000_000_000_000n,
            debt_cap: cap,
          },
          total_collateral_ratio: 109_999_999_999_999n,
          total_deposits: 0n,
          shutdown_time: nowSeconds,
          minting_debt_allowed: false,
        },
      }).fetcher,
    );
    expect(collection.checks.find((check) => check.key === "risk:xlm:debt-cap")?.status).toBe(
      "critical",
    );
    expect(
      collection.checks.find((check) => check.key === "risk:xlm:collateral-ratio")?.status,
    ).toBe("critical");
    expect(collection.checks.find((check) => check.key === "risk:xlm:sp-coverage")?.status).toBe(
      "warning",
    );
    expect(collection.checks.find((check) => check.key === "risk:xlm:shutdown")?.status).toBe(
      "critical",
    );
    expect(collection.checks.find((check) => check.key === "risk:xlm:minting")?.status).toBe(
      "warning",
    );
  });

  it("requires actual bot progress even when both health routes say healthy", async () => {
    const setup = config();
    setup.bots = [
      { name: "redemption", kind: "redemption", url: "http://127.0.0.1:3001", maxAgeMs: 60_000 },
    ];
    const collection = await collectHealth(
      setup,
      now,
      mockFetch({
        botBody: {
          running: true,
          lastSuccessAt: "2026-11-22T11:00:00Z",
          latestLedger: "1000",
          lastError: null,
        },
      }).fetcher,
    );
    expect(collection.checks.find((check) => check.category === "bots")?.status).toBe("critical");
    const missing = await collectHealth(
      setup,
      now,
      mockFetch({ botBody: { running: true, latestLedger: "1000" } }).fetcher,
    );
    expect(missing.checks.find((check) => check.category === "bots")?.status).toBe("unknown");
  });

  it("separates live-but-not-ready from dead bots and validates all liquidation branches", async () => {
    const setup = config();
    setup.bots = [{ name: "ttl", kind: "ttl", url: "http://127.0.0.1:3002", maxAgeMs: 60_000 }];
    const notReady = await collectHealth(setup, now, mockFetch({ botNotReady: true }).fetcher);
    expect(notReady.checks.find((check) => check.category === "bots")?.status).toBe("warning");
    setup.bots = [
      { name: "liquidation", kind: "liquidation", url: "http://127.0.0.1:3000", maxAgeMs: 60_000 },
    ];
    const missing = await collectHealth(
      setup,
      now,
      mockFetch({ botBody: { branches: [] } }).fetcher,
    );
    expect(missing.checks.find((check) => check.category === "bots")?.status).toBe("unknown");
    const healthy = await collectHealth(
      setup,
      now,
      mockFetch({
        botBody: {
          branches: [
            {
              branch: "xlm",
              ready: true,
              latestLedger: "1000",
              eventLedger: "999",
              eventCursor: "cursor",
              lastReconciledAt: "2026-11-22T11:59:50",
              error: null,
            },
          ],
        },
      }).fetcher,
    );
    expect(healthy.checks.find((check) => check.category === "bots")?.status).toBe("ok");
  });

  it("does not expose credentials or provider errors on transport failure", async () => {
    const setup = config();
    setup.deployment.rpcUrls = ["https://rpc.example/secret-key"];
    const fetcher = (async () => {
      throw new Error("secret-key leaked by provider");
    }) as typeof fetch;
    const collection = await collectHealth(setup, now, fetcher);
    expect(JSON.stringify(collection)).not.toContain("secret-key");
    expect(collection.checks.filter((check) => check.category === "risk")).toHaveLength(5);
  });

  it("uses each bot's progress age limit so periodic TTL audits do not look dead between audits", async () => {
    const setup = config();
    setup.bots = [{ name: "ttl", kind: "ttl", url: "http://127.0.0.1:3002", maxAgeMs: 7_200_000 }];
    const collection = await collectHealth(
      setup,
      now,
      mockFetch({
        botBody: {
          running: true,
          lastSuccessAt: "2026-11-22T11:50:00Z",
          latestLedger: "880",
          lastError: null,
        },
      }).fetcher,
    );
    expect(collection.checks.find((check) => check.category === "bots")?.status).toBe("ok");
  });

  it("evaluates fresh evidence against response time when requests advance the clock", async () => {
    let observedNow = now;
    const base = mockFetch({
      values: {
        price: {
          price: 20_000_000_000_000n,
          updated_at: nowSeconds + 20n,
        },
      },
    });
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await base.fetcher(input, init);
      const method = (JSON.parse(String(init?.body)) as { method: string }).method;
      if (method === "getLedgers") {
        observedNow = new Date(now.getTime() + 10_000);
        const body = (await response.json()) as { result: { latestLedgerCloseTime: number } };
        body.result.latestLedgerCloseTime = Number(nowSeconds) + 10;
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "simulateTransaction") observedNow = new Date(now.getTime() + 20_000);
      return response;
    }) as typeof fetch;
    const collection = await collectHealth(config(), undefined, fetcher, () => observedNow);
    expect(collection.checks.find((check) => check.category === "rpc")).toMatchObject({
      status: "ok",
      observedAt: "2026-11-22T12:00:10.000Z",
      details: { ageSeconds: 0 },
    });
    expect(collection.checks.find((check) => check.category === "oracle")).toMatchObject({
      status: "ok",
      observedAt: "2026-11-22T12:00:20.000Z",
      details: { ageSeconds: "0" },
    });
  });
});
