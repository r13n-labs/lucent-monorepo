import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router";

import { fetchLatestTrove } from "@/adapters/query.ts";
import { EnableStarUsd } from "@/components/protocol/EnableStarUsd.tsx";
import { FundAccount } from "@/components/protocol/FundAccount.tsx";
import { VaultActionPanel } from "@/components/protocol/VaultActionPanel.tsx";
import { VaultSummary } from "@/components/protocol/VaultSummary.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { useProtocol } from "@/state/protocol.tsx";

export function VaultDetailPage() {
  const { troveId } = useParams();
  const id = Number(troveId);
  const { config, branch, wallet } = useProtocol();
  const vaultQuery = useQuery({
    queryKey: ["vault", config?.fingerprint, id],
    queryFn: () => fetchLatestTrove(config!, id),
    enabled: Boolean(config) && Number.isInteger(id) && id > 0,
    retry: false,
  });

  if (!Number.isInteger(id) || id < 1) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Invalid vault ID</AlertTitle>
      </Alert>
    );
  }

  const ctx = {
    lifecycle: branch?.lifecycle ?? "active",
    redeemable: branch?.redeemable ?? false,
    isFinalLiveVault: (branch?.activeVaults ?? 0n) <= 1n,
    withdrawSafe: true,
    spFunded: Boolean(wallet && wallet.sp.compoundedDeposit > 0n),
  };

  return (
    <>
      <header className="lucent-page-heading">
        <h1>Vault #{id}</h1>
        <p>Review this position and manage collateral, debt, or interest.</p>
      </header>
      <FundAccount />
      <EnableStarUsd />
      {vaultQuery.isLoading ? <Skeleton className="h-64 w-full" /> : null}
      {vaultQuery.error ? (
        <Alert variant="destructive">
          <AlertTitle>Could not load this vault</AlertTitle>
          <AlertDescription>{vaultQuery.error.message}</AlertDescription>
        </Alert>
      ) : null}
      {vaultQuery.data && branch ? (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          <div className="order-2 lg:order-1">
            <VaultSummary vault={vaultQuery.data} price={branch.price} mcr={branch.mcr} />
          </div>
          <VaultActionPanel
            className="order-1 lg:order-2"
            vault={vaultQuery.data}
            ctx={ctx}
          />
        </div>
      ) : null}
    </>
  );
}
