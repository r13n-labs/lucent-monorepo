import { CheckIcon, ChevronDownIcon } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AVAILABLE_NETWORKS, type NetworkId } from "@/config/networks.ts";
import { useProtocol } from "@/state/protocol.tsx";

const LABELS: Record<NetworkId, string> = {
  local: "Local",
  testnet: "Testnet",
  mainnet: "Mainnet",
};

const BUSY_HINT = "Finish the transaction in progress before switching networks.";

export function NetworkSwitcher() {
  const { networkId, profile, switchNetwork, txBusy } = useProtocol();

  // With a single network, render a plain label, not a dropdown.
  if (AVAILABLE_NETWORKS.length < 2) {
    return (
      <span
        className="lucent-network border-border inline-flex h-8 items-center rounded-lg border bg-background px-2.5 text-sm"
        data-local={String(networkId === "local")}
        data-network={networkId}
        aria-label={`Network: ${profile.label}`}
      >
        {profile.label}
      </span>
    );
  }

  return (
      <DropdownMenu>
        <DropdownMenuTrigger
          className="lucent-network border-border inline-flex h-8 items-center gap-1.5 rounded-lg border bg-background px-2.5 text-sm disabled:opacity-60"
          data-local={String(networkId === "local")}
          data-network={networkId}
          aria-label={`Network: ${profile.label}`}
          disabled={txBusy}
          title={txBusy ? BUSY_HINT : undefined}
        >
          {profile.label}
          <ChevronDownIcon className="size-3 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Network</DropdownMenuLabel>
            {AVAILABLE_NETWORKS.map((id) => (
              <DropdownMenuItem key={id} onClick={() => { if (id !== networkId) switchNetwork(id); }}>
                {LABELS[id]}
                {networkId === id ? <CheckIcon className="size-3.5" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
  );
}
