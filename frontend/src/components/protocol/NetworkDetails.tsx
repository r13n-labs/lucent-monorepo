import { CopyIcon } from "lucide-react";

import type { NetworkProfile } from "@/config/networks.ts";

const FIELDS: Array<{ label: string; key: keyof NetworkProfile }> = [
  { label: "Network name", key: "label" },
  { label: "Network passphrase", key: "passphrase" },
  { label: "Soroban RPC URL", key: "rpcUrl" },
  { label: "Horizon URL", key: "horizonUrl" },
  { label: "Friendbot URL", key: "friendbotUrl" },
];

// Raw endpoint URLs for a wallet's custom-network form — not the dev-proxy
// rewrites the app itself uses, which an external wallet can't reach.
export function NetworkDetails({ profile }: { profile: NetworkProfile }) {
  return (
    <dl className="mt-3 flex flex-col gap-1.5">
      {/* Mainnet has no faucet. */}
      {FIELDS.filter(({ key }) => profile[key] !== null).map(({ label, key }) => (
        <div key={label} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <dt className="text-muted-foreground w-40 shrink-0 text-xs">{label}</dt>
          <dd className="flex min-w-0 flex-1 items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md bg-[var(--lucent-material-stage)] px-2 py-1 font-mono text-xs text-[var(--lucent-text-primary)]">
              {profile[key]}
            </code>
            <button
              type="button"
              aria-label={`Copy ${label}`}
              className="text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[var(--lucent-control-text)]"
              onClick={() => void navigator.clipboard.writeText(String(profile[key]))}
            >
              <CopyIcon className="size-3.5" />
            </button>
          </dd>
        </div>
      ))}
    </dl>
  );
}
