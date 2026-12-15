import { BranchCard } from "@/components/protocol/BranchCard.tsx";
import { ClaimCard } from "@/components/protocol/ClaimCard.tsx";
import { EnableStarUsd } from "@/components/protocol/EnableStarUsd.tsx";
import { FundAccount } from "@/components/protocol/FundAccount.tsx";
import { MetricList } from "@/components/protocol/MetricList.tsx";
import { NetworkDetails } from "@/components/protocol/NetworkDetails.tsx";
import { OwnedVaultsSection } from "@/components/protocol/OwnedVaultsSection.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { simulateClaimSurplus } from "@/adapters/transactions.ts";
import { formatStarUsd, formatToken } from "@/domain/format.ts";
import { useTxFlow } from "@/hooks/useTxFlow.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function VaultsPage() {
  const {
    status,
    config,
    address,
    connect,
    profile,
    wrongNetwork,
    branch,
    branchLoading,
    branchError,
    wallet,
    walletLoading,
    walletError,
    refresh,
  } = useProtocol();
  const surplusFlow = useTxFlow(refresh, ["surplus", wallet?.claimableSurplus.toString()]);

  return (
    <>
      <header className="lucent-page-heading">
        <h1>Vaults</h1>
        <p>
          Open or manage your positions, then browse collateral markets to create
          another vault.
        </p>
      </header>
      {status.kind === "missing_config" ? (
        <Alert variant="destructive">
          <AlertTitle>Cannot load the XLM branch</AlertTitle>
          <AlertDescription>{status.message}</AlertDescription>
        </Alert>
      ) : null}
      {wrongNetwork ? (
        <Alert variant="destructive">
          <AlertTitle>Wrong network</AlertTitle>
          <AlertDescription>
            Your wallet is on a different network. Add a custom network with these
            exact values, select it, then reconnect.
            <NetworkDetails profile={profile} />
          </AlertDescription>
        </Alert>
      ) : null}
      {branchError ? (
        <Alert variant="destructive">
          <AlertTitle>RPC error</AlertTitle>
          <AlertDescription>
            {branchError.message}.
            {config?.flags.local_network ? (
              <>
                {" "}If Quickstart was reset, run{" "}
                <code>e2e/scripts/bootstrap-local.sh</code> then{" "}
                <code>npm run config:local</code>.
              </>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {address ? (
        <OwnedVaultsSection
          wallet={wallet}
          branch={branch}
          loading={walletLoading}
        />
      ) : null}
      {branchLoading ? <Skeleton className="h-48 w-full max-w-3xl" /> : null}
      {branch ? (
        <div
          className={
            address
              ? "grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]"
              : "max-w-3xl"
          }
        >
          <BranchCard
            snapshot={branch}
            wallet={wallet}
            connected={Boolean(address)}
            onConnect={() => void connect()}
          />
          {address ? (
            <Card>
              <CardHeader>
                <CardTitle>Wallet summary</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {walletLoading ? <Skeleton className="h-40 w-full" /> : null}
                {walletError ? (
                  <Alert variant="destructive">
                    <AlertTitle>Wallet query failed</AlertTitle>
                    <AlertDescription>{walletError.message}</AlertDescription>
                  </Alert>
                ) : null}
                <FundAccount />
                {wallet?.discovery?.warning ? (
                  <Alert>
                    <AlertTitle>
                      {wallet.discovery.source === "browser" ? "Vault list may be incomplete" : "Vault discovery"}
                    </AlertTitle>
                    <AlertDescription>{wallet.discovery.warning}</AlertDescription>
                  </Alert>
                ) : null}
                {wallet ? (
                  <MetricList
                    metrics={[
                      {
                        label: "Spendable XLM",
                        value: formatToken(wallet.spendableXlm),
                        hint: `XLM you can spend right now. Total balance is ${formatToken(wallet.totalXlm)} XLM; spendable excludes the account reserve and a fee buffer.`,
                      },
                      {
                        label: "Wallet starUSD",
                        value: formatStarUsd(wallet.starUsd),
                        hint: "starUSD currently held in this connected wallet.",
                      },
                      {
                        label: "Known vaults",
                        value: String(wallet.knownVaultIds.length),
                        hint: "Vaults found by the indexer, or by reading the contracts when it is unavailable, plus vaults remembered in this browser.",
                      },
                      {
                        label: "Your vault collateral",
                        value: `${formatToken(wallet.userCollateral)} XLM`,
                        hint: "Sum of XLM collateral across vaults this wallet is known to own.",
                      },
                      {
                        label: "Your vault debt",
                        value: `${formatStarUsd(wallet.userDebt)} starUSD`,
                        hint: "Sum of starUSD debt across vaults this wallet is known to own.",
                      },
                      {
                        label: "Stability Pool deposit",
                        value: `${formatStarUsd(wallet.sp.compoundedDeposit)} starUSD`,
                        hint: "Your current Stability Pool deposit after compounding.",
                      },
                      {
                        label: "Stability Pool gains",
                        value: `${formatToken(wallet.sp.collateralGain)} XLM + ${formatStarUsd(wallet.sp.yieldGain)} starUSD`,
                        hint: "Liquidation collateral and yield available to claim from the Stability Pool.",
                      },
                      {
                        label: "Claimable surplus",
                        value: `${formatToken(wallet.claimableSurplus)} XLM`,
                        hint: "Leftover XLM from a liquidation that you can claim back to this wallet.",
                      },
                    ]}
                  />
                ) : null}
                <EnableStarUsd />
                {wallet && wallet.claimableSurplus > 0n && config ? (
                  <ClaimCard
                    title="Claimable liquidation surplus"
                    asset="XLM"
                    amount={wallet.claimableSurplus}
                    onClaim={() => {
                      void surplusFlow.simulate(() =>
                        simulateClaimSurplus(config, address),
                      ).then((ready) => { if (ready) void surplusFlow.confirm(); });
                    }}
                  />
                ) : null}
              </CardContent>
            </Card>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
