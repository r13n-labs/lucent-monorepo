import { execFileSync, spawnSync } from "node:child_process";
// Resolve tsx from the bot package so the child finds it from any caller directory.
const tsxImport = import.meta.resolve("tsx");

const DEFAULT_IDENTITY = "lucent-redemption-bot-v2";
const EXPECTED_PUBLIC_KEY = "GC6ES6MA2TDU3T2KVYPXGBTF3LE3KZQ4RYY2UZCEHRRRZ2MIANBUCKWR";

function stellar(args: string[]): string {
  return execFileSync(process.env.STELLAR_BIN ?? "stellar", args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  }).trim();
}

function main(): void {
  if (process.env.REDEMPTION_CYCLE_APPLY !== "true") {
    throw new Error("set REDEMPTION_CYCLE_APPLY=true to enable the three-transaction testnet run");
  }
  const automate = process.argv.includes("--automate");
  const envFile = process.env.REDEMPTION_ENV_FILE?.trim() || ".env.testnet";
  const identity = process.env.REDEMPTION_TESTNET_IDENTITY?.trim() || DEFAULT_IDENTITY;
  const publicKey = stellar(["keys", "address", identity]);
  if (identity === DEFAULT_IDENTITY && publicKey !== EXPECTED_PUBLIC_KEY) {
    throw new Error("default redemption identity does not match the reviewed test account");
  }
  const secret = stellar(["keys", "secret", identity]);
  const cycleId = process.env.REDEMPTION_CYCLE_ID?.trim();
  if (!automate && (!cycleId || !/^[A-Za-z0-9._:-]{8,128}$/.test(cycleId))) {
    throw new Error("set a stable REDEMPTION_CYCLE_ID and reuse it after any interrupted run");
  }
  const child = spawnSync(
    process.execPath,
    [
      `--env-file=${envFile}`,
      "--import",
      tsxImport,
      automate
        ? "src/entrypoints/redemption-main.ts"
        : "src/entrypoints/redemption-cycle-one-shot.ts",
      ...(automate ? [] : ["--cycle-id", cycleId as string]),
    ],
    {
      cwd: process.cwd(),
      stdio: "inherit",
      env: {
        ...process.env,
        LUCENT_ENV: "testnet",
        REDEMPTION_VIEWER_PUBLIC_KEY: publicKey,
        REDEMPTION_REDEEMER_SECRET: secret,
        REDEMPTION_FUNDING_MODE: "aquarius",
        REDEMPTION_EXECUTION_ENABLED: "true",
        REDEMPTION_SUBMIT_ENABLED: "true",
        REDEMPTION_ALLOW_TESTNET_EXECUTION: "true",
        REDEMPTION_CYCLE_EXECUTION_ENABLED: "true",
        REDEMPTION_AUTOMATION_ENABLED: automate ? "true" : "false",
        REDEMPTION_AMOUNT_BASE_UNITS: process.env.REDEMPTION_AMOUNT_BASE_UNITS?.trim() || "4000000",
        REDEMPTION_MAX_TRANSACTION_FEE_STROOPS:
          process.env.REDEMPTION_MAX_TRANSACTION_FEE_STROOPS?.trim() || "2000000",
        REDEMPTION_DATA_PATH:
          process.env.REDEMPTION_DATA_PATH?.trim() || "./data/testnet-redemption-cycle.sqlite",
      },
    },
  );
  if (child.error) throw child.error;
  if (child.status !== 0) process.exitCode = child.status ?? 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `testnet cycle runner failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
