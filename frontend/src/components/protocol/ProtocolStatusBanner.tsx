import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { branchStatusLabel } from "@/domain/lifecycle.ts";

import { useProtocol } from "@/state/protocol.tsx";

export function ProtocolStatusBanner() {
  const { config, branch, status, signerKind } = useProtocol();
  if (status.kind === "missing_config") {
    return (
      <Alert variant="destructive">
        <AlertTitle>Local environment is not configured</AlertTitle>
        <AlertDescription>{status.message}</AlertDescription>
      </Alert>
    );
  }
  if (!config) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2">
      {config.flags.local_network || config.flags.mock_oracle ? (
        <Alert>
          <AlertTitle>Local development network</AlertTitle>
          <AlertDescription>
            This UI talks to the E2E Quickstart deployment and a mock XLM/USD
            oracle. Do not use production wallets or funds.
          </AlertDescription>
        </Alert>
      ) : null}
      {signerKind === "agent" ? (
        <Alert>
          <AlertTitle>Agent mode (local)</AlertTitle>
          <AlertDescription>
            This browser holds a local agent session key so automation can operate
            the UI without a wallet extension. The secret stays in this browser’s
            localStorage for the local network only and is cleared on disconnect.
            This path is excluded from production builds.
          </AlertDescription>
        </Alert>
      ) : null}
      {branch && branch.lifecycle !== "active" ? (
        <Alert variant="destructive">
          <AlertTitle>Branch status: {branchStatusLabel(branch.lifecycle)}</AlertTitle>
          <AlertDescription>
            {branch.lifecycle === "mint_paused"
              ? "New debt is paused; repayment and safe collateral management remain available."
              : "Normal vault adjustments are disabled. Use close, funded claims, or urgent redemption where eligible."}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
