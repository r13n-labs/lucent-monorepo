import { describe, expect, it } from "vitest";

import { RpcPool } from "../src/shared/stellar/rpc-pool.js";

describe("RPC pool", () => {
  it("fails over reads and records endpoint health", async () => {
    const pool = new RpcPool(["http://first.invalid/rpc", "http://second.invalid/rpc"]);
    const result = await pool.withEndpoint("test read", async (endpoint) => {
      if (endpoint.url.includes("first")) throw new Error("fetch failed: first endpoint");
      return "ok";
    });
    expect(result).toBe("ok");
    expect(pool.statuses()).toEqual([
      expect.objectContaining({ url: "http://first.invalid/rpc", healthy: false, failures: 1 }),
      expect.objectContaining({ url: "http://second.invalid/rpc", healthy: true, failures: 0 }),
    ]);
  });

  it("surfaces an aggregate failure after exhausting endpoints", async () => {
    const pool = new RpcPool(["http://only.invalid/rpc"]);
    await expect(
      pool.withEndpoint("test read", async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow(/every configured read RPC/);
  });

  it("does not classify a contract-state rejection as an RPC outage", async () => {
    const pool = new RpcPool(["https://healthy.invalid/rpc"]);
    await expect(
      pool.withEndpoint("contract view", async () => {
        throw new Error("Lucent contract error: StalePrice");
      }),
    ).rejects.toThrow(/StalePrice/);
    expect(pool.statuses()[0]).toMatchObject({ healthy: true, failures: 1 });
  });

  it("does not count a logical rejection toward the transport circuit threshold", async () => {
    const calls: string[] = [];
    const pool = new RpcPool(
      ["https://first.invalid/rpc", "https://second.invalid/rpc"],
      {},
      { failureThreshold: 2, cooldownMs: 1_000 },
    );
    await expect(
      pool.withEndpoint("logical rejection", async (endpoint) => {
        calls.push(endpoint.url);
        throw new Error("Lucent contract error: StalePrice");
      }),
    ).rejects.toThrow(/StalePrice/);
    await pool.withEndpoint("one transport failure", async (endpoint) => {
      calls.push(endpoint.url);
      if (endpoint.url.includes("first")) throw new Error("fetch failed");
      return "ok";
    });
    expect(pool.statuses()[0]).toMatchObject({ healthy: false, cooldownUntil: null });
  });

  it("configures a bounded SDK request timeout", async () => {
    const pool = new RpcPool(["https://healthy.invalid/rpc"], {}, { requestTimeoutMs: 1_234 });
    const timeout = await pool.withEndpoint("inspect timeout", async (endpoint) =>
      Number(endpoint.server.httpClient.defaults.timeout),
    );
    expect(timeout).toBe(1_234);
  });

  it("opens a transport-failure circuit and retries it after cooldown", async () => {
    let now = 1_000;
    const calls: string[] = [];
    const pool = new RpcPool(
      ["http://first.invalid/rpc", "http://second.invalid/rpc"],
      {},
      { failureThreshold: 1, cooldownMs: 1_000, clock: () => now },
    );
    await pool.withEndpoint("first pass", async (endpoint) => {
      calls.push(endpoint.url);
      if (endpoint.url.includes("first")) throw new Error("fetch failed");
      return "ok";
    });
    expect(pool.statuses()[0]).toMatchObject({
      healthy: false,
      failures: 1,
      cooldownUntil: new Date(2_000).toISOString(),
    });

    await pool.withEndpoint("during cooldown", async (endpoint) => {
      calls.push(endpoint.url);
      return "ok";
    });
    expect(calls).toEqual([
      "http://first.invalid/rpc",
      "http://second.invalid/rpc",
      "http://second.invalid/rpc",
    ]);

    now = 2_001;
    await pool.withEndpoint("after cooldown", async (endpoint) => {
      calls.push(endpoint.url);
      return "ok";
    });
    expect(calls.at(-1)).toBe("http://first.invalid/rpc");
  });

  it("queries enough endpoints to satisfy an explicit response quorum", async () => {
    const pool = new RpcPool([
      "http://first.invalid/rpc",
      "http://second.invalid/rpc",
      "http://third.invalid/rpc",
    ]);
    const responses = await pool.queryEndpoints("quorum read", 2, async (endpoint) => {
      if (endpoint.url.includes("first")) throw new Error("fetch failed");
      return endpoint.url;
    });
    expect(responses.map((item) => item.value)).toEqual([
      "http://second.invalid/rpc",
      "http://third.invalid/rpc",
    ]);
  });
});
