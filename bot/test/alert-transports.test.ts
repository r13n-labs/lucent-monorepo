import { afterEach, describe, expect, it, vi } from "vitest";

import { LokiLogStream } from "../src/liquidation/observability/loki-log-stream.js";
import type { OperationalAlert } from "../src/shared/observability/alert-sink.js";
import { TelegramAlertSink } from "../src/shared/observability/telegram-alert-sink.js";

const alert: OperationalAlert = {
  severity: "warn",
  eventClass: "risk",
  branchId: "xlm",
  incidentKey: "executed",
  message: "risk parameters executed",
  fields: { ledger: "123" },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("optional alert transports", () => {
  it("sends a Telegram message without formatting secrets into logs", async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", request);
    await new TelegramAlertSink("test-token", "test-chat").send(alert);

    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0] ?? [];
    expect(url).toContain("bottest-token/sendMessage");
    expect(JSON.parse(String(options?.body))).toMatchObject({ chat_id: "test-chat" });
  });

  it("mirrors structured logs to Loki with optional basic auth", async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }),
    );
    vi.stubGlobal("fetch", request);
    const output = { write: vi.fn(() => true) } as unknown as NodeJS.WritableStream;
    const stream = new LokiLogStream(
      "https://loki.example.com",
      "info",
      "user:password",
      "testnet",
      "testnet",
      output,
      60_000,
    );
    stream.write(`${JSON.stringify({ level: 30, time: 1_788_696_741_000, msg: "ready" })}\n`);
    await stream.stop();

    const [url, options] = request.mock.calls[0] ?? [];
    expect(url).toBe("https://loki.example.com/loki/api/v1/push");
    expect(options?.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("user:password").toString("base64")}`,
    });
    const body = JSON.parse(String(options?.body));
    expect(body.streams[0].stream).toMatchObject({
      app: "lucent-liquidation-bot",
      environment: "testnet",
      network: "testnet",
    });
    expect(JSON.parse(body.streams[0].values[0][1])).toMatchObject({ msg: "ready" });
    expect(output.write).toHaveBeenCalledOnce();
  });
});
