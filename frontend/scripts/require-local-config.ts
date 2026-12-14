import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BOOTSTRAP_COMMAND } from "../src/config/constants.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dest = resolve(here, "../src/config/generated/local-deployment.json");

if (!existsSync(dest)) {
  console.error(
    `Browser-safe local config is missing. Run: ${BOOTSTRAP_COMMAND} then npm run config:local`,
  );
  process.exit(1);
}
