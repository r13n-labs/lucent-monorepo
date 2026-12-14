import { xdr } from "@stellar/stellar-sdk";

import { describeFailure } from "../src/shared/stellar/failure-description.js";
import { createRpcServer } from "../src/shared/stellar/rpc-server.js";

// Prints the network's maximum entry TTL. LUCENT_RPC_URL can carry an API key, so a failure prints
// only a sanitized description, never the raw error (the URL constructor's TypeError holds the URL).
class UsageError extends Error {}

async function main(): Promise<void> {
  const rpcUrl = process.env.LUCENT_RPC_URL;
  if (!rpcUrl) throw new UsageError("LUCENT_RPC_URL is required");
  let url: URL;
  try {
    url = new URL(rpcUrl);
  } catch {
    throw new UsageError("LUCENT_RPC_URL must be a valid URL");
  }
  const server = createRpcServer({
    url: url.toString(),
    allowHttp: url.protocol === "http:",
    timeoutMs: 30_000,
  });
  const key = xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
    }),
  );
  const entry = await server.getLedgerEntry(key);
  const settings = entry.val.configSetting().stateArchivalSettings();
  process.stdout.write(`${settings.maxEntryTtl()}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `ttl-network-max failed: ${error instanceof UsageError ? error.message : describeFailure(error)}\n`,
  );
  process.exitCode = 1;
});
