import { Writable } from "node:stream";

import { describeFailure } from "../../shared/stellar/failure-description.js";

const PINO_LEVELS = { debug: 20, info: 30, warn: 40, error: 50 } as const;

type LokiEntry = [timestamp: string, line: string];

function pushUrl(host: string): string {
  return host.endsWith("/loki/api/v1/push") ? host : `${host.replace(/\/$/, "")}/loki/api/v1/push`;
}

export class LokiLogStream extends Writable {
  readonly #url: string;
  readonly #minimumLevel: number;
  readonly #queue: LokiEntry[] = [];
  #timer: NodeJS.Timeout | null = null;
  #flushing: Promise<void> | null = null;
  #stopped = false;
  #lastDropWarningAt = 0;

  constructor(
    host: string,
    minimumLevel: keyof typeof PINO_LEVELS,
    private readonly basicAuth: string | null,
    private readonly environment: string,
    private readonly network: string,
    private readonly output: NodeJS.WritableStream = process.stdout,
    private readonly flushIntervalMs = 1_000,
    private readonly maximumQueuedRecords = 1_000,
    private readonly batchSize = 100,
  ) {
    super();
    this.#url = pushUrl(host);
    this.#minimumLevel = PINO_LEVELS[minimumLevel];
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.output.write(chunk);
    if (!this.#stopped) {
      for (const line of String(chunk).split("\n")) {
        if (line.trim() !== "") this.#enqueue(line);
      }
    }
    callback();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    while (this.#flushing || this.#queue.length > 0) {
      if (this.#flushing) await this.#flushing;
      else await this.#flush();
    }
  }

  #enqueue(line: string): void {
    let record: { level?: unknown; time?: unknown };
    try {
      record = JSON.parse(line) as { level?: unknown; time?: unknown };
    } catch {
      return;
    }
    if (typeof record.level !== "number" || record.level < this.#minimumLevel) return;
    const timestampMs = typeof record.time === "number" ? record.time : Date.now();
    const timestamp = (BigInt(Math.trunc(timestampMs)) * 1_000_000n).toString();
    if (this.#queue.length >= this.maximumQueuedRecords) {
      this.#queue.shift();
      const now = Date.now();
      if (now - this.#lastDropWarningAt >= 60_000) {
        this.#lastDropWarningAt = now;
        process.stderr.write("[Loki transport warning] log buffer full; oldest record dropped\n");
      }
    }
    this.#queue.push([timestamp, line]);
    if (this.#queue.length >= this.batchSize) void this.#flush();
    else this.#scheduleFlush();
  }

  #scheduleFlush(delayMs = this.flushIntervalMs): void {
    if (this.#timer || this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#flush();
    }, delayMs);
    this.#timer.unref();
  }

  #flush(): Promise<void> {
    if (this.#flushing) return this.#flushing;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const values = this.#queue.splice(0, this.batchSize);
    if (values.length === 0) return Promise.resolve();
    this.#flushing = this.#push(values)
      .catch((error) => {
        process.stderr.write(`[Loki transport error - suppressed] ${describeFailure(error)}\n`);
      })
      .finally(() => {
        this.#flushing = null;
        if (this.#queue.length > 0 && !this.#stopped) this.#scheduleFlush(0);
      });
    return this.#flushing;
  }

  async #push(values: LokiEntry[]): Promise<void> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.basicAuth) {
      headers.authorization = `Basic ${Buffer.from(this.basicAuth).toString("base64")}`;
    }
    const response = await fetch(this.#url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        streams: [
          {
            stream: {
              app: "lucent-liquidation-bot",
              environment: this.environment,
              network: this.network,
            },
            values,
          },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Loki returned HTTP ${response.status}`);
  }
}
