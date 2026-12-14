import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatStarUsd, formatToken, shortAddress } from "@/domain/format.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function WalletControl() {
  const {
    address,
    connect,
    connectAgent,
    disconnect,
    wallet,
    config,
    agentAvailable,
    signerKind,
  } = useProtocol();
  if (!address) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={() => void connect()}>
          Connect wallet
        </Button>
        {agentAvailable ? (
          <Button type="button" variant="outline" onClick={() => void connectAgent()}>
            Agent mode (local)
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      {wallet ? (
        <p className="text-muted-foreground text-sm">
          {formatToken(wallet.spendableXlm)} XLM · {formatStarUsd(wallet.starUsd)}{" "}
          {config?.assets.star_usd.code ?? "starUSD"}
        </p>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger className="border-border inline-flex h-8 items-center rounded-lg border bg-background px-2.5 text-sm">
          {signerKind === "agent" ? "agent " : ""}
          {shortAddress(address)}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Account</DropdownMenuLabel>
            <DropdownMenuItem
              onClick={() => void navigator.clipboard.writeText(address)}
            >
              Copy address
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => void disconnect()}>
            Disconnect
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
