import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BOOTSTRAP_COMMAND, sanitizeLocalDeployment } from "../src/config/sanitize.ts";
import { resolveIndexerFromEnv } from "./indexer-env.ts";

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, "../../e2e/.local/deployment.json");
const dest = resolve(here, "../src/config/generated/local-deployment.json");

function die(detail?: string): never {
  const extra = detail ? ` (${detail})` : "";
  console.error(`Local deployment manifest is missing or invalid. Run: ${BOOTSTRAP_COMMAND}${extra}`);
  process.exit(1);
}

if (!existsSync(source)) {
  die(`not found at ${source}`);
}

try {
  const raw = JSON.parse(readFileSync(source, "utf8")) as unknown;
  const { config: sanitized } = resolveIndexerFromEnv(sanitizeLocalDeployment(raw));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, `${JSON.stringify(sanitized, null, 2)}\n`);
  console.log(`wrote ${dest}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(BOOTSTRAP_COMMAND)) {
    console.error(message);
    process.exit(1);
  }
  die(message);
}
