import { randomUUID } from "node:crypto";

import { Networks } from "@stellar/stellar-sdk";

import { loadRedemptionConfig } from "../redemption/config/schema.js";
import { cycleEvidence } from "../redemption/services/cycle-evidence.js";
import { RedemptionSqliteStore } from "../redemption/storage/sqlite-store.js";
import { redemptionNetworkFingerprint } from "../shared/domain/network-identity.js";
import { prettyJson } from "../shared/serialization/json.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

// Stop the bot first. The normal store may migrate old databases; the process lock prevents
// reading or migrating a database owned by another execution process.
function main(): void {
  const index = process.argv.indexOf("--cycle-id");
  const id = index >= 0 ? process.argv[index + 1] : undefined;
  if (!id || !/^[A-Za-z0-9._:-]{8,128}$/.test(id))
    throw new Error("provide --cycle-id <stable-cycle-id>");
  const config = loadRedemptionConfig();
  if (
    config.runtime.executionEnabled ||
    config.runtime.submitEnabled ||
    config.runtime.automationEnabled ||
    config.runtime.cycleExecutionEnabled
  ) {
    throw new Error("disable all execution and automation gates before exporting evidence");
  }
  if (config.deployment.networkPassphrase !== Networks.TESTNET)
    throw new Error("evidence exporter requires Stellar testnet");
  const lock = new ProcessLock(config.runtime.dataPath, randomUUID());
  lock.acquire();
  let store: RedemptionSqliteStore | null = null;
  try {
    store = new RedemptionSqliteStore(config.runtime.dataPath);
    store.verifyIntegrity();
    const cycle = store.getCycle(id);
    if (!cycle) throw new Error("cycle not found");
    const expectedFingerprint = redemptionNetworkFingerprint(config.deployment);
    if (
      cycle.networkFingerprint !== expectedFingerprint ||
      cycle.sourceAccount !== config.runtime.viewerPublicKey
    ) {
      throw new Error("cycle does not match the configured deployment and account");
    }
    process.stdout.write(`${prettyJson(cycleEvidence(store, cycle))}\n`);
  } finally {
    try {
      store?.close();
    } finally {
      lock.release();
    }
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `evidence export failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
