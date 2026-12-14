/**
 * Local ledger time helpers.
 *
 * Time-dependent journeys must fail if the ledger timestamp does not
 * advance. Do not skip economic assertions inside a passing test.
 */

export class LedgerTimeDidNotAdvanceError extends Error {
  readonly name = "LedgerTimeDidNotAdvanceError";
  constructor(
    readonly before: number,
    readonly after: number,
    readonly requestedSeconds: number,
  ) {
    super(
      `ledger time did not advance: before=${before} after=${after} requested=${requestedSeconds}s`,
    );
  }
}

export type LedgerClock = {
  readTimestamp(): Promise<number>;
  requestAdvance(seconds: number): Promise<void>;
  waitUntil(opts: {
    target: number;
    timeoutMs: number;
    pollMs?: number;
  }): Promise<number>;
};

export function assertLedgerAdvanced(opts: {
  before: number;
  after: number;
  requestedSeconds: number;
}): void {
  if (opts.requestedSeconds <= 0) {
    throw new Error(`requestedSeconds must be positive, got ${opts.requestedSeconds}`);
  }
  if (opts.after < opts.before + opts.requestedSeconds) {
    throw new LedgerTimeDidNotAdvanceError(
      opts.before,
      opts.after,
      opts.requestedSeconds,
    );
  }
}

export async function advanceAndAssertLedgerTime(
  seconds: number,
  clock: LedgerClock,
  timeoutMs = 120_000,
): Promise<{ before: number; after: number }> {
  const before = await clock.readTimestamp();
  const target = before + seconds;
  await clock.requestAdvance(seconds);
  const after = await clock.waitUntil({ target, timeoutMs });
  assertLedgerAdvanced({ before, after, requestedSeconds: seconds });
  return { before, after };
}

function horizonUrl(): string {
  return process.env.E2E_HORIZON_URL ?? "http://localhost:8000";
}

function coreUrl(): string {
  return process.env.E2E_STELLAR_CORE_URL ?? "http://localhost:11626";
}

function containerName(): string {
  return process.env.E2E_STELLAR_CONTAINER ?? "lucent-e2e-stellar";
}

export async function readHorizonLedgerTimestamp(
  url = horizonUrl(),
): Promise<number> {
  const res = await fetch(`${url.replace(/\/$/, "")}/ledgers?order=desc&limit=1`);
  if (!res.ok) {
    throw new Error(`horizon ledgers HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    _embedded?: { records?: Array<{ closed_at?: string; close_time?: number }> };
  };
  const record = body._embedded?.records?.[0];
  if (!record) {
    throw new Error("horizon returned no ledgers");
  }
  if (typeof record.close_time === "number" && record.close_time > 0) {
    return record.close_time;
  }
  if (record.closed_at) {
    const ms = Date.parse(record.closed_at);
    if (!Number.isFinite(ms)) {
      throw new Error(`unparseable closed_at: ${record.closed_at}`);
    }
    return Math.floor(ms / 1000);
  }
  throw new Error("horizon ledger missing closed_at");
}

export async function waitForLedgerTimestampAdvance(opts: {
  readTimestamp: () => Promise<number>;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<{ before: number; after: number }> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const pollMs = opts.pollMs ?? 100;
  const sleep =
    opts.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const before = await opts.readTimestamp();
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(pollMs);
    const after = await opts.readTimestamp();
    if (after > before) {
      return { before, after };
    }
  }

  throw new LedgerTimeDidNotAdvanceError(before, before, 1);
}

async function dockerExec(args: string[]): Promise<{ ok: boolean; out: string }> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      timeout: 15_000,
    });
    return { ok: true, out: `${stdout}\n${stderr}` };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, out: `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}` };
  }
}

async function requestAdvanceFaketime(seconds: number): Promise<boolean> {
  const hours = Math.max(1, Math.ceil(seconds / 3600));
  const result = await dockerExec([
    "exec",
    containerName(),
    "bash",
    "-c",
    `echo "+${hours}h x1" > /etc/faketimerc`,
  ]);
  return result.ok;
}

async function requestAdvanceCoreHttp(seconds: number): Promise<boolean> {
  const target = Math.floor(Date.now() / 1000) + seconds;
  const iso = new Date(target * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  try {
    const res = await fetch(
      `${coreUrl()}/upgrades?mode=set&upgradetime=${encodeURIComponent(iso)}`,
    );
    if (res.ok) {
      return true;
    }
  } catch {
    // try docker exec to core's localhost
  }
  const viaDocker = await dockerExec([
    "exec",
    containerName(),
    "curl",
    "-sf",
    `http://127.0.0.1:11626/upgrades?mode=set&upgradetime=${iso}`,
  ]);
  return viaDocker.ok;
}

export async function requestLocalLedgerAdvance(seconds: number): Promise<void> {
  const faketime = await requestAdvanceFaketime(seconds);
  if (faketime) {
    return;
  }
  const core = await requestAdvanceCoreHttp(seconds);
  if (core) {
    return;
  }
  throw new Error(
    "no local ledger-time advance mechanism (faketimerc / stellar-core HTTP) succeeded",
  );
}

export function localLedgerClock(): LedgerClock {
  return {
    readTimestamp: () => readHorizonLedgerTimestamp(),
    requestAdvance: (seconds) => requestLocalLedgerAdvance(seconds),
    waitUntil: async ({ target, timeoutMs, pollMs = 1000 }) => {
      const deadline = Date.now() + timeoutMs;
      let latest = await readHorizonLedgerTimestamp();
      while (latest < target && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        latest = await readHorizonLedgerTimestamp();
      }
      return latest;
    },
  };
}

/**
 * Advance local ledger time and fail if the reread timestamp is not at or
 * beyond the target. Time-suite setup must call this; it does not skip.
 */
export async function advanceLedgerTime(seconds: number): Promise<number> {
  const { after } = await advanceAndAssertLedgerTime(
    seconds,
    localLedgerClock(),
  );
  return after;
}
