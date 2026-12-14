import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * A loopback JSON-RPC endpoint whose answer to each request is decided by the test. It records the
 * method and the (possibly faked) `Date.now()` of every request that reached it, so a test can
 * assert what was sent, when, and in what order. A handler may return a promise to hold a request.
 */

export type Reply =
  | { kind: "result"; result: unknown }
  | { kind: "http"; status: number; headers?: Record<string, string>; body?: string };

export type Received = { method: string; at: number; nth: number };

export type Handler = (request: Received) => Reply | Promise<Reply>;

const HEALTHY = {
  status: "healthy",
  latestLedger: 100,
  oldestLedger: 1,
  ledgerRetentionWindow: 99,
};

export const ok = (result: unknown = HEALTHY): Reply => ({ kind: "result", result });
export const http = (
  status: number,
  headers: Record<string, string> = {},
  body = "rate limit exceeded",
): Reply => ({ kind: "http", status, headers, body });

export class ScriptedRpc {
  readonly received: Received[] = [];
  handler: Handler = () => ok();
  url = "";
  #server: Server | null = null;
  readonly #counts = new Map<string, number>();

  async start(): Promise<void> {
    const server = createServer((request, response) => void this.#handle(request, response));
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no TCP address");
    this.url = `http://127.0.0.1:${address.port}/scripted-key`;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    this.#server = null;
  }

  methods(): string[] {
    return this.received.map((entry) => entry.method);
  }

  count(method: string): number {
    return this.received.filter((entry) => entry.method === method).length;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body: { id: number; method: string } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const nth = (this.#counts.get(body.method) ?? 0) + 1;
    this.#counts.set(body.method, nth);
    const received = { method: body.method, at: Date.now(), nth };
    this.received.push(received);
    const reply = await this.handler(received);
    if (reply.kind === "http") {
      response.writeHead(reply.status, { "content-type": "text/plain", ...reply.headers });
      response.end(reply.body ?? "");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: reply.result }));
  }
}

const TRANSACTION_ABSENT = {
  status: "NOT_FOUND",
  latestLedger: 100,
  latestLedgerCloseTime: "1700000100",
  oldestLedger: 1,
  oldestLedgerCloseTime: "1700000000",
};

export const notFound = (): Reply => ok(TRANSACTION_ABSENT);

export const pending = (hash: string): Reply =>
  ok({ status: "PENDING", hash, latestLedger: 100, latestLedgerCloseTime: "1700000100" });
