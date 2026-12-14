import { BOOTSTRAP_COMMAND } from "./constants.ts";
import type { SanitizedDeployment } from "./types.ts";

export type ConfigLoadResult =
  | { ok: true; config: SanitizedDeployment }
  | { ok: false; error: string; bootstrapCommand: string };

// Committed and always bundled: this is what production serves.
import mainnetDeployment from "./generated/mainnet-deployment.json";
import testnetDeployment from "./generated/testnet-deployment.json";

// Gitignored and dev-only. `import.meta.env.DEV` is statically false in a
// production build, so the branch below is eliminated and the eager glob is
// tree-shaken away — a developer's localhost endpoints can never ship.
const localModules = import.meta.env.DEV
  ? import.meta.glob("./generated/local-deployment.json", {
      eager: true,
      import: "default",
    })
  : {};

// Same reasoning for the indexer: a loopback URL must never reach a committed
// public config, because that file is what production serves. Running
// `npm run config:<network>` with LUCENT_ALLOW_LOOPBACK_INDEXER=1 writes
// indexer.<network>.dev.json instead — gitignored, behind the same statically
// false branch, and one file per network.
const devIndexerModules = import.meta.env.DEV
  ? import.meta.glob("./generated/indexer.*.dev.json", {
      eager: true,
      import: "default",
    })
  : {};

export const LOCAL_NETWORK_ENABLED = Boolean(import.meta.env.DEV);

/** Apply the dev indexer overlay, when one exists for this network. */
function withDevIndexer(config: SanitizedDeployment): SanitizedDeployment {
  if (!import.meta.env.DEV) return config;
  const overlay = (Object.values(devIndexerModules) as
    Array<{ network?: string; url?: string; fingerprint?: string }>)
    .find((candidate) => candidate.network === config.network.name);
  if (!overlay?.url || !overlay.fingerprint) {
    return config;
  }
  return { ...config, indexer: { url: overlay.url, fingerprint: overlay.fingerprint } };
}

export function loadTestnetConfig(): SanitizedDeployment {
  return withDevIndexer(testnetDeployment as SanitizedDeployment);
}

export function loadMainnetConfig(): SanitizedDeployment {
  return withDevIndexer(mainnetDeployment as unknown as SanitizedDeployment);
}

export function loadLocalConfig(): ConfigLoadResult {
  const values = Object.values(localModules);
  if (values.length === 0) {
    return {
      ok: false,
      error:
        "Browser-safe local deployment config is missing. The app never loads e2e/.local/deployment.json directly.",
      bootstrapCommand: BOOTSTRAP_COMMAND,
    };
  }
  return { ok: true, config: withDevIndexer(values[0] as SanitizedDeployment) };
}

export function configErrorMessage(result: Extract<ConfigLoadResult, { ok: false }>): string {
  return `${result.error} Run: ${result.bootstrapCommand} then npm run config:local`;
}
