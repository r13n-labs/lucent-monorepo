/**
 * Records the read-only mainnet RPC exchanges behind test/fixtures/mainnet-assembly.json.
 *
 *   LUCENT_RPC_URL=<mainnet Soroban RPC> node --import tsx scripts/record-assembly-fixture.ts
 *
 * Only getLedgerEntries and simulateTransaction are forwarded. Nothing is signed or submitted, and
 * the RPC URL (which can carry an API key in its path or userinfo) is never written: the fixture
 * holds response bodies only. It is never printed either: a failure prints a sanitized line (stage,
 * error name, error code, HTTP status) and exits non-zero. Raw errors are not printed because Node
 * and the HTTP stack attach the URL to them (`input`, `cause`, `config`, `request`).
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { describeFailure } from "../src/shared/stellar/failure-description.js";
import {
  CASES,
  type CaseName,
  type RecordedExchange,
  installRpc,
  runSourceAccountAuth,
  runTtlExtension,
} from "../test/assembly-cases.js";

const FORWARDED = new Set(["getLedgerEntries", "simulateTransaction"]);
const DEFAULT_OUTPUT = resolve(
  import.meta.dirname,
  "../test/fixtures/mainnet-assembly-exchanges.json",
);

/** An error whose message was written by this script and is safe to print. */
export class RecordingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingError";
  }
}

export type RecordOptions = {
  rpcUrl: string;
  outputPath?: string;
  stdout?: (text: string) => void;
};

export async function recordFixture(options: RecordOptions): Promise<void> {
  const { rpcUrl } = options;
  const realFetch = globalThis.fetch;
  const exchanges: RecordedExchange[] = [];
  let current: CaseName = "ttl-extension";
  const restore = installRpc(async (method, params, digest) => {
    if (!FORWARDED.has(method)) throw new RecordingError(`refusing to forward ${method}`);
    const response = await realFetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body: unknown = await response.json();
    exchanges.push({ case: current, method, requestSha256: digest, params, response: body });
    return body;
  });
  try {
    for (const name of CASES) {
      current = name;
      if (name === "ttl-extension") await runTtlExtension();
      else await runSourceAccountAuth();
    }
  } finally {
    restore();
  }
  const text = JSON.stringify(exchanges, null, 2);
  if (text.includes("://") || text.includes(rpcUrl)) {
    throw new RecordingError("fixture would contain a URL");
  }
  writeFileSync(options.outputPath ?? DEFAULT_OUTPUT, `${text}\n`);
  (options.stdout ?? ((line) => process.stdout.write(line)))(
    `recorded ${exchanges.length} exchanges\n`,
  );
}

/** Script boundary: returns the exit code and writes only sanitized text. */
export async function main(
  env: Record<string, string | undefined>,
  io: { stdout(text: string): void; stderr(text: string): void },
  outputPath?: string,
): Promise<number> {
  const rpcUrl = env.LUCENT_RPC_URL;
  if (!rpcUrl) {
    io.stderr("record-assembly-fixture failed: LUCENT_RPC_URL is required\n");
    return 1;
  }
  try {
    await recordFixture({
      rpcUrl,
      stdout: io.stdout,
      ...(outputPath ? { outputPath } : {}),
    });
    return 0;
  } catch (error) {
    io.stderr(
      `record-assembly-fixture failed: ${error instanceof RecordingError ? error.message : describeFailure(error)}\n`,
    );
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.env, {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
