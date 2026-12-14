import { describe, expect, it, vi } from "vitest";
import { FRESH_MS, MAX_STALE_MS, handleRequest, type EdgeCache, type Env } from "./handler.ts";

const env: Env = { MONITOR_API_URL: "https://monitor.example/lucent-monitor/", STELLAR_NETWORK: "testnet" };
const get = (path: string, init?: RequestInit) => new Request(`https://status.example${path}`, init);
const ok = (body: unknown) =>
  vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));

/** In-memory stand-in for caches.default (ignores max-age; the handler checks age itself). */
function memoryCache(): EdgeCache & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    async match(request) {
      return store.get(request.url)?.clone();
    },
    async put(request, response) {
      store.set(request.url, response.clone());
    },
  };
}

/** Collects waitUntil promises so a test can settle background work. */
function background() {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    settle: async () => {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    },
  };
}

describe("status proxy", () => {
  it("proxies /api/status to the fixed upstream path with a 15 s cache header", async () => {
    const upstream = ok({ status: "ready" });
    const res = await handleRequest(get("/api/status"), env, { fetch: upstream });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=15");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-lucent-network")).toBe("testnet");
    expect(res.headers.get("x-lucent-cache")).toBe("miss");
    expect(await res.json()).toEqual({ status: "ready" });
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://monitor.example/lucent-monitor/v1/monitoring/status");
    expect(init.method).toBe("GET");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("proxies /api/events", async () => {
    const upstream = ok({ events: [] });
    const res = await handleRequest(get("/api/events"), env, { fetch: upstream });
    expect(res.status).toBe(200);
    expect(upstream.mock.calls[0]?.[0]).toBe("https://monitor.example/lucent-monitor/v1/monitoring/events");
  });

  it("never forwards client query strings or arbitrary paths", async () => {
    const upstream = ok({});
    await handleRequest(get("/api/status?url=https://evil.example&x=1"), env, { fetch: upstream });
    expect(upstream.mock.calls[0]?.[0]).toBe("https://monitor.example/lucent-monitor/v1/monitoring/status");
    for (const path of ["/api/outbox", "/api/status/extra", "/api/", "/api/__proto__", "/api/constructor", "/api/%2e%2e/metrics"]) {
      const res = await handleRequest(get(path), env, { fetch: upstream });
      expect(res.status).toBe(404);
    }
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("rejects non-GET methods without calling upstream", async () => {
    const upstream = ok({});
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "HEAD"]) {
      const res = await handleRequest(get("/api/status", { method }), env, { fetch: upstream });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns 502 with no-store when upstream fails", async () => {
    const res = await handleRequest(get("/api/status"), env, { fetch: vi.fn(async () => { throw new Error("boom"); }) });
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "upstream unreachable" });
  });

  it("returns 502 for an upstream error status", async () => {
    const res = await handleRequest(get("/api/events"), env, { fetch: vi.fn(async () => new Response("{}", { status: 500 })) });
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 502 for non-JSON upstream bodies", async () => {
    const res = await handleRequest(get("/api/status"), env, { fetch: vi.fn(async () => new Response("<html>oops</html>", { status: 200 })) });
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "upstream returned non-JSON" });
  });

  it("uses the default monitor URL when the var is unset", async () => {
    const upstream = ok({});
    await handleRequest(get("/api/status"), {}, { fetch: upstream });
    expect(upstream.mock.calls[0]?.[0]).toBe("https://aws1.r13n.dev/lucent-monitor/v1/monitoring/status");
  });
});

describe("stale-while-revalidate cache", () => {
  it("serves a fresh cached copy without contacting the monitor", async () => {
    const cache = memoryCache();
    const bg = background();
    let now = 1_000_000;
    const first = ok({ n: 1 });
    await handleRequest(get("/api/status"), env, { fetch: first, cache, now: () => now, ...bg });
    await bg.settle();
    expect(cache.store.size).toBe(1);

    now += FRESH_MS - 1;
    const second = ok({ n: 2 });
    const res = await handleRequest(get("/api/status"), env, { fetch: second, cache, now: () => now, ...bg });
    expect(res.headers.get("x-lucent-cache")).toBe("hit");
    expect(res.headers.get("x-lucent-network")).toBe("testnet");
    expect(await res.json()).toEqual({ n: 1 });
    expect(second).not.toHaveBeenCalled();
  });

  it("serves a stale copy immediately and refreshes it in the background", async () => {
    const cache = memoryCache();
    const bg = background();
    let now = 1_000_000;
    await handleRequest(get("/api/status"), env, { fetch: ok({ n: 1 }), cache, now: () => now, ...bg });
    await bg.settle();

    now += FRESH_MS;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ n: 2 }), { status: 200 });
    });
    // The monitor has not answered yet, but the visitor already has data.
    const res = await handleRequest(get("/api/status"), env, { fetch: slow, cache, now: () => now, ...bg });
    expect(res.headers.get("x-lucent-cache")).toBe("stale");
    expect(await res.json()).toEqual({ n: 1 });
    expect(slow).toHaveBeenCalledTimes(1);

    release();
    await bg.settle();
    const next = await handleRequest(get("/api/status"), env, { fetch: ok({ n: 3 }), cache, now: () => now, ...bg });
    expect(next.headers.get("x-lucent-cache")).toBe("hit");
    expect(await next.json()).toEqual({ n: 2 });
  });

  it("shares one in-flight upstream fetch between concurrent requests", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const upstream = vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ n: 1 }), { status: 200 });
    });
    const both = Promise.all([
      handleRequest(get("/api/events"), env, { fetch: upstream }),
      handleRequest(get("/api/events"), env, { fetch: upstream }),
    ]);
    release();
    const responses = await both;
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("waits for the monitor once the copy is older than the stale limit, so outages surface", async () => {
    const cache = memoryCache();
    const bg = background();
    let now = 1_000_000;
    await handleRequest(get("/api/status"), env, { fetch: ok({ n: 1 }), cache, now: () => now, ...bg });
    await bg.settle();

    now += MAX_STALE_MS;
    const down = vi.fn(async () => new Response("{}", { status: 503 }));
    const res = await handleRequest(get("/api/status"), env, { fetch: down, cache, now: () => now, ...bg });
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(down).toHaveBeenCalledTimes(1);
  });

  it("does not cache upstream failures", async () => {
    const cache = memoryCache();
    const bg = background();
    const res = await handleRequest(get("/api/status"), env, {
      fetch: vi.fn(async () => new Response("nope", { status: 200 })),
      cache,
      ...bg,
    });
    await bg.settle();
    expect(res.status).toBe(502);
    expect(cache.store.size).toBe(0);
  });

  it("keys the cache on this origin and route only", async () => {
    const cache = memoryCache();
    const bg = background();
    await handleRequest(get("/api/status?bust=1"), env, { fetch: ok({}), cache, ...bg });
    await bg.settle();
    expect([...cache.store.keys()]).toEqual(["https://status.example/__lucent-monitor-cache/v1/monitoring/status"]);
  });

  it("falls back to the monitor when the cache read throws", async () => {
    const broken: EdgeCache = {
      match: async () => {
        throw new Error("cache down");
      },
      put: async () => {},
    };
    const upstream = ok({ n: 1 });
    const res = await handleRequest(get("/api/status"), env, { fetch: upstream, cache: broken });
    expect(res.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
