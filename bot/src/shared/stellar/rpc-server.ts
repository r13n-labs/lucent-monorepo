import { rpc } from "@stellar/stellar-sdk";

import {
  type RpcLimiter,
  type RpcPermit,
  type RpcPriority,
  type RpcQueueEntry,
  RpcQueueTimeoutError,
  scopedRpcPriority,
} from "./rpc-limiter.js";
import {
  type RpcThrottle,
  RpcThrottledError,
  type RpcThrottleTicket,
  type ThrottleSignal,
  parseRetryAfter,
  throttleSignalOf,
} from "./rpc-throttle.js";

/**
 * A Soroban RPC response that never arrived intact: the connection failed, the
 * response timed out (before or after the headers), the body was truncated or
 * oversized, or a 2xx body was not a JSON-RPC 2.0 response. These are availability
 * failures of one endpoint, so callers may retry or fail over. They say nothing
 * about whether a request was applied, so submit paths must still reconcile.
 */
export type RpcTransportFailure = "timeout" | "network" | "oversize" | "malformed";

export class RpcTransportError extends Error {
  readonly failure: RpcTransportFailure;

  constructor(failure: RpcTransportFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RpcTransportError";
    this.failure = failure;
  }
}

/**
 * How one JSON-RPC request ended, as a closed label set: `ok` (a JSON-RPC result), `rpc_error`
 * (a JSON-RPC error object), an HTTP status class (`http_429` is split out because it is the quota
 * signal), or a transport failure kind. Never a message, URL or key.
 */
export type RpcRequestOutcome =
  | "ok"
  | "rpc_error"
  | "http_429"
  | "http_4xx"
  | "http_5xx"
  | "http_other"
  | RpcTransportFailure
  /** Refused locally while backing off from a throttle: nothing was sent to the RPC. */
  | "backoff"
  /** Refused locally because the limiter's queue was too long to start in time: nothing was sent. */
  | "queue_timeout";

export type RpcRequestRecord = {
  /** The JSON-RPC method, for example `getLatestLedger`; `unknown` when the body has none. */
  method: string;
  outcome: RpcRequestOutcome;
  /**
   * Response size in bytes: the Content-Length when the server sent one (the wire size), otherwise
   * the serialized size of the decoded body. Zero when no response body arrived.
   */
  responseBytes: number;
};

export type RpcRequestObserver = (record: RpcRequestRecord) => void;

export type RpcServerOptions = {
  url: string;
  allowHttp?: boolean;
  headers?: Record<string, string>;
  /** Bounds the whole exchange (connect, headers and body), not only the first byte. */
  timeoutMs: number;
  /**
   * Called once per request that reached the transport, with the method, outcome and response size.
   * It receives no URL, header or body, so it is safe to turn into metric labels. A throwing
   * observer is ignored: instrumentation must never fail an RPC call.
   */
  observer?: RpcRequestObserver;
  /**
   * Shared back-off state of this endpoint. When set, a throttling response (429, or 503 with
   * `Retry-After`) closes the gate and later requests fail locally until it reopens. Never retries.
   */
  throttle?: RpcThrottle;
  /**
   * Paces this endpoint's requests (concurrency cap, requests per second, FIFO queue with
   * priorities) and retries idempotent reads once after a rate-limit 429. Shared by every client of
   * the endpoint, so the budget is the process's, not each client's. Without one, requests leave
   * immediately.
   */
  limiter?: RpcLimiter;
  /**
   * The priority of this client's requests when no `runWithRpcPriority` scope says otherwise.
   * `execution` is for the clients that act on chain (the executors); the default is `monitor`.
   */
  priority?: RpcPriority;
};

/**
 * JSON-RPC methods that only read, so asking again after a rate-limit response cannot change what
 * the chain or the provider does. `sendTransaction` is deliberately absent: a submission is sent
 * at most once, and its outcome is reconciled by looking the transaction up afterwards.
 */
const IDEMPOTENT_READS: ReadonlySet<string> = new Set([
  "simulateTransaction",
  "getLedgerEntries",
  "getEvents",
  "getHealth",
  "getLatestLedger",
  "getNetwork",
  "getFeeStats",
  "getTransaction",
]);

/** Used when a rate-limit response has no `Retry-After`: a per-second limit reopens within one. */
const DEFAULT_RETRY_DELAY_MS = 1_000;

// Largest JSON-RPC response accepted. getLatestLedger and getLedgers carry
// base64 ledger metadata of several MB on mainnet, so this is a runaway guard.
const MAXIMUM_RESPONSE_BYTES = 64 * 1024 * 1024;

type HttpAdapter = NonNullable<rpc.Server["httpClient"]["defaults"]["adapter"]>;

function httpStatusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("response" in error)) return null;
  const response = error.response;
  if (
    typeof response === "object" &&
    response !== null &&
    "status" in response &&
    typeof response.status === "number"
  ) {
    return response.status;
  }
  return null;
}

function responseOf(error: unknown): { headers: unknown; data: unknown } {
  if (typeof error !== "object" || error === null || !("response" in error)) {
    return { headers: null, data: null };
  }
  const response = error.response;
  if (typeof response !== "object" || response === null) return { headers: null, data: null };
  return {
    headers: "headers" in response ? response.headers : null,
    data: "data" in response ? response.data : null,
  };
}

/** The throttle signal of an HTTP error response. The body is pattern-matched, never retained. */
function throttleOf(error: unknown, status: number): ThrottleSignal | null {
  const { headers, data } = responseOf(error);
  let body = "";
  try {
    body = (typeof data === "string" ? data : (JSON.stringify(data) ?? "")).slice(0, 4_096);
  } catch {
    body = "";
  }
  return throttleSignalOf(
    status,
    parseRetryAfter(headerValue(headers, "retry-after"), Date.now()),
    body,
  );
}

function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || /^timeout of \d+ms exceeded$/.test(error.message);
}

/**
 * An HTTP error status from the RPC. It carries only the status: the HTTP
 * client's own error holds `config`, `request` and `headers`, which include the
 * request URL (the RPC API key rides in the URL path) and any auth headers, so
 * it must never travel past this boundary. Callers read `response.status`.
 */
export class RpcHttpStatusError extends Error {
  readonly response: { readonly status: number };
  /** What the response says about throttling or quota; null for an ordinary HTTP error. */
  readonly throttle: ThrottleSignal | null;

  constructor(status: number, message: string, throttle: ThrottleSignal | null = null) {
    super(message);
    this.name = "RpcHttpStatusError";
    this.response = { status };
    this.throttle = throttle;
  }
}

const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi;

/**
 * Removes the endpoint URL (and any other URL, and the endpoint host) from
 * text that came from a lower layer. Node, undici and the HTTP client sometimes
 * echo the request URL in a message, for example when it carries credentials.
 */
function redact(text: string, endpointUrl: string): string {
  let result = text.replace(URL_IN_TEXT, "<redacted-url>");
  let parsed: URL | null = null;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    // An unparsable endpoint URL cannot be matched piecewise; the pattern above still applies.
  }
  const secrets = [endpointUrl];
  if (parsed) {
    secrets.push(parsed.host, parsed.hostname, parsed.username, parsed.password);
    if (parsed.pathname.length > 1) secrets.push(parsed.pathname.slice(1));
  }
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join("<redacted>");
  }
  return result;
}

function codeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  if ("code" in error && typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code)) {
    return error.code;
  }
  return "cause" in error ? codeOf(error.cause) : null;
}

/** A replacement for a lower-layer error: its name, a redacted message and its error code only. */
function sanitizedCause(error: unknown, endpointUrl: string): Error {
  const message = redact(error instanceof Error ? error.message : String(error), endpointUrl);
  const copy = new Error(message);
  copy.name = error instanceof Error ? error.name : "Error";
  const code = codeOf(error);
  if (code) Object.defineProperty(copy, "code", { value: code, enumerable: true });
  return copy;
}

function classifyTransportError(error: unknown, timeoutMs: number, endpointUrl: string): unknown {
  if (error instanceof RpcTransportError || error instanceof RpcHttpStatusError) return error;
  // HTTP status errors keep their status: callers read response.status.
  const status = httpStatusOf(error);
  if (status !== null) {
    const message = error instanceof Error ? error.message : `HTTP ${status}`;
    return new RpcHttpStatusError(status, redact(message, endpointUrl), throttleOf(error, status));
  }
  const cause = sanitizedCause(error, endpointUrl);
  if (isTimeout(error)) {
    return new RpcTransportError(
      "timeout",
      `RPC response timeout: no complete response within ${timeoutMs}ms`,
      { cause },
    );
  }
  if (error instanceof Error && /maxContentLength size of \d+ exceeded/.test(error.message)) {
    return new RpcTransportError("oversize", `RPC response too large: ${cause.message}`, {
      cause,
    });
  }
  const code = codeOf(error);
  const detail = `${cause.message}${code && !cause.message.includes(code) ? ` (${code})` : ""}`;
  return new RpcTransportError("network", `RPC network error: ${detail}`, { cause });
}

/**
 * Why `data` is not one JSON-RPC 2.0 response object, or null when it is. Only the envelope is
 * checked, never the payload: a legitimate JSON-RPC `error` object passes through unchanged for the
 * SDK to throw. A gateway or proxy that answers HTTP 200 with its own JSON ({"status": "..."}),
 * `null`, a string or an array is not an RPC node answering: the SDK would return `undefined` for
 * it (`response.data?.result`), which a caller can mistake for success, or feed it to a parser that
 * throws an unclassified error. Batch responses (arrays) are rejected because the keepers never
 * send batch requests, so an array can only be something other than the answer to their request.
 */
function envelopeProblem(data: unknown): string | null {
  if (Array.isArray(data)) return "batch responses are not supported";
  if (typeof data !== "object" || data === null) return "body is not a JSON object";
  if (!("jsonrpc" in data) || data.jsonrpc !== "2.0") return 'missing "jsonrpc": "2.0"';
  const hasResult = Object.hasOwn(data, "result");
  const hasError = Object.hasOwn(data, "error");
  if (hasResult && hasError) return "both result and error are present";
  if (!hasResult && !hasError) return "neither result nor error is present";
  const error: unknown = Object.getOwnPropertyDescriptor(data, "error")?.value;
  if (hasError && (typeof error !== "object" || error === null)) return "error is not an object";
  return null;
}

function assertJsonRpcEnvelope(data: unknown, status: number): void {
  const problem = envelopeProblem(data);
  if (problem !== null) {
    throw new RpcTransportError(
      "malformed",
      `RPC response was not a JSON-RPC 2.0 response (HTTP ${status}): ${problem}`,
    );
  }
}

const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/** The JSON-RPC method of an outgoing request body, restricted to a safe label value. */
function requestMethod(data: unknown): string {
  let body: unknown = data;
  if (typeof data === "string") {
    try {
      body = JSON.parse(data);
    } catch {
      return "unknown";
    }
  }
  if (typeof body !== "object" || body === null || !("method" in body)) return "unknown";
  const method = body.method;
  return typeof method === "string" && METHOD_PATTERN.test(method) ? method : "unknown";
}

function outcomeOfError(error: unknown): RpcRequestOutcome {
  if (error instanceof RpcTransportError) return error.failure;
  if (error instanceof RpcThrottledError) return "backoff";
  if (error instanceof RpcQueueTimeoutError) return "queue_timeout";
  if (error instanceof RpcHttpStatusError) {
    const status = error.response.status;
    if (status === 429) return "http_429";
    if (status >= 400 && status < 500) return "http_4xx";
    if (status >= 500 && status < 600) return "http_5xx";
    return "http_other";
  }
  return "network";
}

function headerValue(headers: unknown, name: string): string | null {
  if (typeof headers !== "object" || headers === null) return null;
  if ("get" in headers && typeof headers.get === "function") {
    const value: unknown = headers.get(name);
    return typeof value === "string" ? value : null;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return entry && typeof entry[1] === "string" ? entry[1] : null;
}

function responseBytesOf(response: { data?: unknown; headers?: unknown }): number {
  const declared = headerValue(response.headers, "content-length");
  if (declared !== null && /^\d+$/.test(declared)) return Number(declared);
  try {
    return Buffer.byteLength(JSON.stringify(response.data) ?? "");
  } catch {
    return 0;
  }
}

function hasRpcError(data: unknown): boolean {
  return typeof data === "object" && data !== null && Object.hasOwn(data, "error");
}

/**
 * How long to wait before asking again after a rate-limit answer, or null when the request must
 * surface it instead: only idempotent reads are repeated, only within the retry budget, only when
 * the gate was open for this request (a recovery probe that is throttled must lengthen the
 * back-off), never for a quota answer, and only when the delay fits the request's deadline.
 */
function retryDelayOf(
  limiter: RpcLimiter | undefined,
  method: string,
  attempt: number,
  entry: RpcQueueEntry | undefined,
  ticket: RpcThrottleTicket | null,
  signal: ThrottleSignal,
): number | null {
  if (!limiter || !entry || signal.quotaExhausted) return null;
  if (!IDEMPOTENT_READS.has(method) || attempt >= limiter.readRetries) return null;
  if (ticket?.probe) return null;
  const delay = signal.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS;
  if (delay > limiter.maxRetryDelayMs) return null;
  return limiter.now() + delay <= entry.deadlineAt ? delay : null;
}

/**
 * Builds the only kind of `rpc.Server` the keepers use.
 *
 * SDK 16 reads the response body inside an HTTP adapter whose default
 * implementation swallows body-read failures and returns a response without
 * `data`; the JSON-RPC layer then fails with an unclassifiable
 * `TypeError: Cannot convert undefined or null to object`. Setting
 * `maxContentLength` (a documented request option) selects the SDK's bounded
 * fetch adapter, which rejects when the body stalls or is cut off. The adapter
 * wrapper below is the supported `defaults.adapter` seam; it turns every
 * transport failure into an `RpcTransportError` and rejects any 2xx body that is not a
 * JSON-RPC 2.0 response envelope (HTTP error statuses are left to the status path).
 */
export function createRpcServer(options: RpcServerOptions): rpc.Server {
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error("RPC request timeout must be a positive integer number of milliseconds");
  }
  let server: rpc.Server;
  try {
    server = new rpc.Server(options.url, {
      allowHttp: options.allowHttp ?? false,
      ...(options.headers ? { headers: options.headers } : {}),
    });
  } catch {
    // The constructor error (a TypeError with an `input` property, or an SDK error whose
    // message quotes it) repeats the configured URL, which can carry an API key.
    throw new Error("RPC URL is not valid for the Stellar SDK client");
  }
  const defaults = server.httpClient.defaults;
  const inner: HttpAdapter | undefined = defaults.adapter;
  if (!inner) throw new Error("Stellar SDK HTTP client has no adapter to wrap");
  const timeoutMs = options.timeoutMs;
  defaults.timeout = timeoutMs;
  defaults.maxContentLength = MAXIMUM_RESPONSE_BYTES;
  const observer = options.observer;
  const observe = (method: string, outcome: RpcRequestOutcome, responseBytes: number): void => {
    if (!observer) return;
    try {
      observer({ method, outcome, responseBytes });
    } catch {
      // Instrumentation must never fail or alter an RPC call.
    }
  };
  const throttle = options.throttle;
  const limiter = options.limiter;
  const defaultPriority = options.priority ?? "monitor";
  defaults.adapter = async (config) => {
    const method = observer || limiter ? requestMethod(config.data) : "unknown";
    const priority = scopedRpcPriority() ?? defaultPriority;
    let entry: RpcQueueEntry | undefined;
    // A rate-limit answer held back while the request waits for its retry; see `retryDelayOf`.
    let deferred: {
      error: RpcHttpStatusError;
      ticket: RpcThrottleTicket | null;
      signal: ThrottleSignal;
    } | null = null;
    for (let attempt = 0; ; attempt += 1) {
      let permit: RpcPermit | null = null;
      if (limiter) {
        try {
          permit = await limiter.acquire(priority, entry);
        } catch (error) {
          if (deferred) {
            // The retry could not start in time: the request ends as the 429 it was, and the gate
            // hears about it after all.
            if (throttle && deferred.ticket)
              throttle.recordThrottled(deferred.ticket, deferred.signal);
            throw deferred.error;
          }
          observe(method, outcomeOfError(error), 0);
          throw error;
        }
        entry = permit.entry;
      }
      deferred = null;
      try {
        // The gate is consulted when the request is about to leave, not when it joined the queue:
        // a request that waited behind a gate that has closed since must not be sent.
        // The ticket ties this request's completion to the generation and probe slot it was admitted in.
        let ticket: RpcThrottleTicket | null = null;
        if (throttle) {
          try {
            ticket = throttle.admit();
          } catch (error) {
            permit?.unsent();
            observe(method, "backoff", 0);
            throw error;
          }
        }
        const completed = (outcome: "success" | "failure"): void => {
          if (outcome === "success") {
            permit?.success();
            if (throttle && ticket) throttle.recordSuccess(ticket);
          } else {
            permit?.failed();
            if (throttle && ticket) throttle.recordOtherFailure(ticket);
          }
        };
        let response: Awaited<ReturnType<HttpAdapter>>;
        try {
          response = await inner(config);
        } catch (error) {
          const classified = classifyTransportError(error, timeoutMs, options.url);
          observe(method, outcomeOfError(classified), 0);
          if (classified instanceof RpcHttpStatusError && classified.throttle) {
            const signal = classified.throttle;
            const delay = retryDelayOf(limiter, method, attempt, entry, ticket, signal);
            const pause = Math.min(
              signal.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS,
              limiter?.maxRetryDelayMs ?? 0,
            );
            if (signal.quotaExhausted) permit?.failed();
            else permit?.rateLimited(delay ?? pause);
            if (delay !== null) {
              // Absorbed: the limiter slows down and waits, the request goes again, and the gate
              // stays open. A second answer of the same kind is no longer absorbed.
              deferred = { error: classified, ticket, signal };
              continue;
            }
            if (throttle && ticket) throttle.recordThrottled(ticket, signal);
          } else {
            completed("failure");
          }
          throw classified;
        }
        try {
          assertJsonRpcEnvelope(response.data, response.status);
        } catch (error) {
          completed("failure");
          observe(method, outcomeOfError(error), observer ? responseBytesOf(response) : 0);
          throw error;
        }
        completed("success");
        if (observer) {
          observe(
            method,
            hasRpcError(response.data) ? "rpc_error" : "ok",
            responseBytesOf(response),
          );
        }
        return response;
      } finally {
        // Never leave a slot held, whatever ended the request (idempotent once it was reported).
        permit?.failed();
      }
    }
  };
  return server;
}
