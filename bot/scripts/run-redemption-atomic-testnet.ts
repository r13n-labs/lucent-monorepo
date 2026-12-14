import { execFileSync, spawn } from "node:child_process";
// Resolve tsx from the bot package so the child finds it from any caller directory.
const tsxImport = import.meta.resolve("tsx");

const identity = process.env.REDEMPTION_TESTNET_IDENTITY?.trim() || "lucent-redemption-bot-v2";
const envFile = process.env.REDEMPTION_ENV_FILE?.trim() || ".env.redemption-atomic";
const apply = process.env.REDEMPTION_ATOMIC_APPLY === "true";
const watch = process.argv.includes("--watch");
const reconcile = process.argv.includes("--reconcile");
if (process.argv.slice(2).some((arg) => !["--watch", "--reconcile"].includes(arg)))
  throw new Error("supported flags: --watch or --reconcile");
if (watch && reconcile) throw new Error("choose --watch or --reconcile");
const stellar = (args: string[]): string =>
  execFileSync(process.env.STELLAR_BIN ?? "stellar", args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  }).trim();
const publicKey = stellar(["keys", "address", identity]);
if (
  identity === "lucent-redemption-bot-v2" &&
  publicKey !== "GC6ES6MA2TDU3T2KVYPXGBTF3LE3KZQ4RYY2UZCEHRRRZ2MIANBUCKWR"
)
  throw new Error("reviewed testnet identity mismatch");
const child = spawn(
  process.execPath,
  [
    `--env-file=${envFile}`,
    "--import",
    tsxImport,
    "src/entrypoints/redemption-atomic.ts",
    ...process.argv.slice(2),
  ],
  {
    cwd: process.cwd(),
    stdio: "inherit",
    env: {
      ...process.env,
      LUCENT_ENV: "testnet",
      REDEMPTION_VIEWER_PUBLIC_KEY: publicKey,
      REDEMPTION_REDEEMER_SECRET: apply && !reconcile ? stellar(["keys", "secret", identity]) : "",
      REDEMPTION_FUNDING_MODE: "aquarius",
      REDEMPTION_EXECUTION_ENABLED: String(apply && !reconcile),
      REDEMPTION_SUBMIT_ENABLED: String(apply && !reconcile),
      REDEMPTION_ALLOW_TESTNET_EXECUTION: String(apply && !reconcile),
      REDEMPTION_CYCLE_EXECUTION_ENABLED: String(apply && !reconcile),
      REDEMPTION_AUTOMATION_ENABLED: String(watch),
      REDEMPTION_REQUIRE_APPROVAL: "false",
    },
  },
);
// Forward service-manager signals as well as terminal Ctrl-C so the worker can
// finish a durable signing checkpoint and stop before another broadcast.
const interrupt = () => child.kill("SIGINT");
const terminate = () => child.kill("SIGTERM");
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);
const cleanup = () => {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
};
child.once("error", (error) => {
  cleanup();
  process.stderr.write(`atomic launcher failed: ${error.message}\n`);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  cleanup();
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
});
