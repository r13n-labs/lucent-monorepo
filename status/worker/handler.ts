// Read-only proxy for the Lucent operations monitor's public JSON API.
//
// Only two fixed upstream paths are ever fetched; nothing from the client
// (path, query string, headers) is forwarded. Everything else on this origin
// is served from static assets (see runWorkerFirst in cloudflare.config.ts).
//
// Responses are served stale-while-revalidate from the data centre's Cache
// API: a copy younger than FRESH_MS is served as is; one up to MAX_STALE_MS old
// is served immediately while a single background fetch refreshes it; anything
// older (or absent) waits for the monitor. The edge-to-monitor round trip
// (seconds from a cold data centre) is therefore off the visitor's path, while
// a dead monitor still surfaces as 502 within MAX_STALE_MS.

export interface Env {
  /** Monitor base URL, e.g. https://aws1.r13n.dev/lucent-monitor */
  MONITOR_API_URL?: string;
  /** "testnet" | "mainnet"; surfaced to the page for explorer links. */
  STELLAR_NETWORK?: string;
}

/** The subset of the Workers Cache API (`caches.default`) used here. */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type Deps = {
  fetch?: FetchLike;
  /** Omit (or null) to bypass caching, e.g. where no Cache API exists. */
  cache?: EdgeCache | null;
  /** Keeps background refreshes alive after the response is sent. */
  waitUntil?: (promise: Promise<unknown>) => void;
  now?: () => number;
};

export const DEFAULT_MONITOR_API_URL = "https://aws1.r13n.dev/lucent-monitor";
export const UPSTREAM_TIMEOUT_MS = 8_000;
export const CLIENT_CACHE_SECONDS = 15;
/** A cached copy younger than this is served without contacting the monitor. */
export const FRESH_MS = 15_000;
/** Upper bound on the age of a copy served while the monitor is refetched. */
export const MAX_STALE_MS = 60_000;
const MAX_BODY_CHARS = 1_000_000;
const FETCHED_AT_HEADER = "x-lucent-fetched-at";
const CACHE_KEY_PREFIX = "/__lucent-monitor-cache";

const ROUTES: Record<string, string> = {
  "/api/status": "/v1/monitoring/status",
  "/api/events": "/v1/monitoring/events",
};

type Entry = { body: string; fetchedAt: number };

class UpstreamError extends Error {}

// One upstream fetch per path per isolate at a time, shared by concurrent
// visitors and background refreshes.
const inflight = new Map<string, Promise<Entry>>();

function json(
  body: string,
  status: number,
  cacheControl: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

function errorResponse(status: number, message: string, extra: Record<string, string> = {}): Response {
  return json(JSON.stringify({ error: message }), status, "no-store", extra);
}

async function fetchUpstream(url: string, fetchFn: FetchLike, now: () => number): Promise<Entry> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("monitor upstream fetch failed", String(error));
    throw new UpstreamError("upstream unreachable");
  }
  if (!response.ok) throw new UpstreamError(`upstream returned ${response.status}`);
  const body = await response.text();
  if (body.length > MAX_BODY_CHARS) throw new UpstreamError("upstream response too large");
  try {
    JSON.parse(body);
  } catch {
    throw new UpstreamError("upstream returned non-JSON");
  }
  return { body, fetchedAt: now() };
}

function refresh(
  url: string,
  cacheKey: Request,
  deps: Required<Pick<Deps, "fetch" | "now" | "waitUntil">> & { cache: EdgeCache | null },
): Promise<Entry> {
  const pending = inflight.get(url);
  if (pending) return pending;
  const task = fetchUpstream(url, deps.fetch, deps.now)
    .then((entry) => {
      if (deps.cache) {
        const stored = new Response(entry.body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            // Evicted once it is too old to serve at all.
            "cache-control": `public, max-age=${MAX_STALE_MS / 1000}`,
            [FETCHED_AT_HEADER]: String(entry.fetchedAt),
          },
        });
        deps.waitUntil(
          deps.cache.put(cacheKey, stored).catch((error: unknown) => {
            console.error("status cache put failed", String(error));
          }),
        );
      }
      return entry;
    })
    .finally(() => inflight.delete(url));
  inflight.set(url, task);
  return task;
}

async function readCache(cache: EdgeCache | null, key: Request): Promise<Entry | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const fetchedAt = Number(hit.headers.get(FETCHED_AT_HEADER));
    if (!Number.isFinite(fetchedAt)) return null;
    return { body: await hit.text(), fetchedAt };
  } catch (error) {
    console.error("status cache read failed", String(error));
    return null;
  }
}

export async function handleRequest(request: Request, env: Env, deps: Deps = {}): Promise<Response> {
  const path = new URL(request.url).pathname;
  const upstreamPath = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
  if (!upstreamPath) return errorResponse(404, "not found");
  if (request.method !== "GET") return errorResponse(405, "method not allowed", { allow: "GET" });

  const base = (env.MONITOR_API_URL || DEFAULT_MONITOR_API_URL).replace(/\/+$/, "");
  const network = env.STELLAR_NETWORK === "mainnet" ? "mainnet" : "testnet";
  const url = `${base}${upstreamPath}`;
  const resolved = {
    fetch: deps.fetch ?? ((input: string, init: RequestInit) => fetch(input, init)),
    cache: deps.cache ?? null,
    waitUntil: deps.waitUntil ?? ((promise: Promise<unknown>) => void promise.catch(() => {})),
    now: deps.now ?? Date.now,
  };
  // Keyed on this origin, never on anything the client sent beyond the route.
  const cacheKey = new Request(new URL(`${CACHE_KEY_PREFIX}${upstreamPath}`, request.url));
  const respond = (entry: Entry, cacheState: "hit" | "stale" | "miss") =>
    json(entry.body, 200, `public, max-age=${CLIENT_CACHE_SECONDS}`, {
      "x-lucent-network": network,
      "x-lucent-cache": cacheState,
    });

  const cached = await readCache(resolved.cache, cacheKey);
  if (cached) {
    const age = resolved.now() - cached.fetchedAt;
    if (age >= 0 && age < FRESH_MS) return respond(cached, "hit");
    if (age >= 0 && age < MAX_STALE_MS) {
      resolved.waitUntil(refresh(url, cacheKey, resolved).catch(() => {}));
      return respond(cached, "stale");
    }
  }

  try {
    return respond(await refresh(url, cacheKey, resolved), "miss");
  } catch (error) {
    if (error instanceof UpstreamError) return errorResponse(502, error.message);
    console.error("status proxy failed", String(error));
    return errorResponse(502, "upstream unreachable");
  }
}
