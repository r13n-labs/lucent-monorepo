/**
 * Invoke Lucent contracts via Stellar CLI.
 *
 * Nested Soroban auth trees (BorrowerOperations → ActivePool → SAC) are
 * reliably assembled by the CLI. Journeys still assert outcomes in TypeScript
 * with the JS SDK (balances, views).
 */
import { execFileSync } from "node:child_process";
import type { NetworkConfig } from "../network.js";

const STELLAR = process.env.STELLAR_BIN ?? "stellar";

/**
 * Stellar CLI prints emoji (ℹ️ 🌎 ❌). GitHub Actions' runner tracer can
 * crash with EncoderFallbackException when a log header truncates inside a
 * UTF-16 surrogate pair (`\\uD83C`). Keep thrown diagnostics in ASCII.
 */
export function sanitizeCliDiagnostics(text: string): string {
  return text
    .replace(/[\uD800-\uDFFF]/g, "")
    .replace(/[^\n\r\t\x20-\x7E]/g, "");
}

export const DEFAULT_INSTRUCTION_LEEWAY = "25000000";

export function stellarInvokeArgv(opts: {
  sourceIdentity: string;
  contractId: string;
  method: string;
  args: string[];
  send?: boolean;
}): string[] {
  const quiet = opts.send === false;
  const leeway =
    process.env.E2E_INSTRUCTION_LEEWAY ?? DEFAULT_INSTRUCTION_LEEWAY;
  return [
    "contract",
    "invoke",
    ...(quiet ? ["--quiet"] : []),
    "--no-cache",
    "--network",
    process.env.E2E_STELLAR_NETWORK_NAME ?? "local",
    "--source-account",
    opts.sourceIdentity,
    "--id",
    opts.contractId,
    // Simulation can underestimate CPU; execution then traps with
    // InvokeHostFunction(Trapped) after a successful sim. Pad the budget
    // on mutations only. Views do not submit.
    ...(quiet ? [] : ["--instruction-leeway", leeway]),
    `--send=${opts.send === false ? "no" : "yes"}`,
    "--",
    opts.method,
    ...opts.args,
  ];
}

export function cliInvokeJson(opts: {
  network: NetworkConfig;
  sourceIdentity: string;
  contractId: string;
  method: string;
  args: string[];
  send?: boolean;
}): unknown {
  // Views can use --quiet for clean JSON; mutations keep diagnostics on stderr.
  const argv = stellarInvokeArgv(opts);
  const env = {
    ...process.env,
    PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? ""}`,
    STELLAR_RPC_URL: opts.network.rpcUrl,
    STELLAR_NETWORK_PASSPHRASE: opts.network.passphrase,
  };

  const parseOut = (out: string): unknown => {
    // CLI logs progress mixed with the JSON result; take the last JSON-ish line.
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (
        line.startsWith("{") ||
        line.startsWith("[") ||
        line.startsWith('"') ||
        /^-?\d+$/.test(line) ||
        line === "true" ||
        line === "false" ||
        line === "null"
      ) {
        try {
          return JSON.parse(line);
        } catch {
          return line;
        }
      }
    }
    return null;
  };

  try {
    const out = execFileSync(STELLAR, argv, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      env,
    });
    return parseOut(out);
  } catch (err) {
    const e = err as {
      stderr?: string;
      message?: string;
      stdout?: string;
      status?: number;
    };
    const blob = sanitizeCliDiagnostics(
      `${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`,
    );
    const hashMatch = blob.match(/\b([0-9a-f]{64})\b/i);
    throw new Error(
      `stellar invoke ${opts.method} failed (exit ${e.status ?? "?"}` +
        `${hashMatch ? `; hash=${hashMatch[1]} (do not resubmit)` : ""}):\n` +
        blob,
    );
  }
}

/** Map role key files to stellar identity aliases created by bootstrap-local.sh */
export function identityForRole(
  role: "admin" | "borrower_a" | "borrower_b" | "borrower_c",
): string {
  return `e2e-${role}`;
}
