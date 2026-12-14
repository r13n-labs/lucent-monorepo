import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRpcServer } from "../src/shared/stellar/rpc-server.js";
import { RpcThrottle } from "../src/shared/stellar/rpc-throttle.js";

/**
 * A loopback RPC that holds every request until the test answers it, so completions can be
 * interleaved in any order relative to when the requests were sent.
 */
class HeldRpc {
  readonly held: Array<{ response: ServerResponse; id: number }> = [];
  received = 0;
  #server: Server | null = null;
  url = "";

  async start(): Promise<void> {
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body: { id: number } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        this.received += 1;
        this.held.push({ response, id: body.id });
      });
    });
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no TCP address");
    this.url = `http://127.0.0.1:${address.port}/key`;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }

  /** Waits until `count` requests have arrived in total. */
  async arrived(count: number): Promise<void> {
    await vi.waitFor(() => expect(this.received).toBeGreaterThanOrEqual(count));
  }

  #take(index: number): { response: ServerResponse; id: number } {
    const entry = this.held[index];
    if (!entry) throw new Error(`request ${index} has not arrived`);
    return entry;
  }

  ok(index: number): void {
    const { response, id } = this.#take(index);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          status: "healthy",
          latestLedger: 100,
          oldestLedger: 1,
          ledgerRetentionWindow: 99,
        },
      }),
    );
  }

  status(index: number, status: number, headers: Record<string, string> = {}, body = ""): void {
    const { response } = this.#take(index);
    response.writeHead(status, { "content-type": "text/plain", ...headers });
    response.end(body);
  }
}

let rpc: HeldRpc;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-25T10:00:00Z"));
  rpc = new HeldRpc();
  await rpc.start();
});
afterEach(async () => {
  vi.useRealTimers();
  await rpc.stop();
});

function client() {
  const gate = new RpcThrottle({ baseMs: 2_000, maxMs: 60_000, random: () => 0 });
  const server = createRpcServer({
    url: rpc.url,
    allowHttp: true,
    timeoutMs: 10_000,
    throttle: gate,
  });
  const outcomes: string[] = [];
  const send = (label: string) =>
    server.getHealth().then(
      () => outcomes.push(`${label}:ok`),
      (error: unknown) =>
        outcomes.push(`${label}:${error instanceof Error ? error.name : "error"}`),
    );
  return { gate, send, outcomes };
}

describe("throttle gate with concurrent requests", () => {
  it("keeps a newer Retry-After closed when many older in-flight requests succeed afterwards", async () => {
    const { gate, send } = client();
    const inFlight = Array.from({ length: 25 }, (_, index) => send(`r${index}`));
    await rpc.arrived(25);

    rpc.status(24, 429, { "retry-after": "30" }); // a later request's 429 closes the gate...
    await inFlight[24];
    expect(gate.status().state).toBe("rate_limited");
    for (let index = 0; index < 24; index += 1) rpc.ok(index); // ...then 24 older ones succeed
    await Promise.all(inFlight);

    expect(gate.status()).toMatchObject({ state: "rate_limited", consecutive: 1 });
    const sent = rpc.received;
    await expect(send("after")).resolves.toBeGreaterThan(0);
    expect(rpc.received).toBe(sent); // refused locally, nothing sent
  });

  it("lets only the current probe's success reopen the gate and release its slot", async () => {
    const { gate, send, outcomes } = client();
    const early = [send("early-a"), send("early-b"), send("early-c")];
    const trigger = send("trigger");
    await rpc.arrived(4);
    rpc.status(3, 429, { "retry-after": "10" });
    await trigger;

    vi.setSystemTime(Date.now() + 10_000);
    const probe = send("probe");
    await rpc.arrived(5);
    await send("waiting"); // refused: the probe owns the slot
    expect(rpc.received).toBe(5);

    rpc.status(0, 500); // an older request fails for an unrelated reason: must not free the slot
    rpc.ok(1); // and an older success: must not reopen the gate
    await Promise.all([early[0], early[1]]);
    expect(gate.status().state).toBe("rate_limited");
    await send("still-waiting");
    expect(rpc.received).toBe(5);

    rpc.ok(4); // the probe answers
    await probe;
    expect(gate.status().state).toBe("ok");
    const afterRecovery = send("recovered");
    await rpc.arrived(6);
    rpc.ok(5);
    await afterRecovery;
    rpc.ok(2);
    await early[2];
    expect(outcomes).toContain("recovered:ok");
    expect(outcomes.filter((outcome) => outcome.endsWith("RpcThrottledError"))).toHaveLength(2);
  });

  it("does not let an older failure release a newer probe's slot", async () => {
    const { gate, send } = client();
    const older = send("older");
    const trigger = send("trigger");
    await rpc.arrived(2);
    rpc.status(1, 429, { "retry-after": "5" });
    await trigger;
    vi.setSystemTime(Date.now() + 5_000);
    const probe = send("probe");
    await rpc.arrived(3);
    rpc.status(0, 503); // plain 503: an unrelated failure of the older request
    await older;
    await send("second-probe-attempt"); // still refused
    expect(rpc.received).toBe(3);
    rpc.status(2, 429, { "retry-after": "20" }); // the probe itself is throttled: closed longer
    await probe;
    expect(gate.status()).toMatchObject({ state: "rate_limited", consecutive: 2 });
  });

  it("keeps quota evidence for the whole episode, whatever later 429s say", async () => {
    const { gate, send } = client();
    const a = send("a");
    const b = send("b");
    await rpc.arrived(2);
    rpc.status(0, 429, {}, '{"error":"Monthly quota exceeded for this plan"}');
    await a;
    expect(gate.status().state).toBe("quota_exhausted");
    rpc.status(1, 429, { "retry-after": "1" }, "Too Many Requests"); // a plainer, older 429
    await b;
    expect(gate.status().state).toBe("quota_exhausted");
    expect(gate.status().consecutive).toBe(1);

    vi.setSystemTime(Date.now() + 61_000);
    const probe = send("probe");
    await rpc.arrived(3);
    rpc.status(2, 429, {}, "Too Many Requests"); // the probe is throttled without quota wording
    await probe;
    expect(gate.status().state).toBe("quota_exhausted");

    vi.setSystemTime(Date.now() + 61_000);
    const second = send("probe-2");
    await rpc.arrived(4);
    rpc.ok(3);
    await second;
    expect(gate.status().state).toBe("ok");
  });
});
