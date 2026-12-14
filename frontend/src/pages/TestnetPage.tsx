import { useQuery } from "@tanstack/react-query";

import { fetchNativeAccount, fundAddress } from "@/adapters/faucet.ts";
import { NetworkDetails } from "@/components/protocol/NetworkDetails.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { MetricList } from "@/components/protocol/MetricList.tsx";
import { Skeleton } from "@/components/ui/skeleton";
import { formatToken, shortAddress } from "@/domain/format.ts";
import { toastFundFailed, toastFunded, toastFunding } from "@/lib/tx-toast.ts";
import { useProtocol } from "@/state/protocol.tsx";
import { useState } from "react";

// Funding-only surface for networks with no deployed Lucent branch.
export function TestnetPage() {
  const { profile, address, connect } = useProtocol();
  const [pending, setPending] = useState(false);

  const account = useQuery({
    queryKey: ["testnet-account", profile.id, address],
    queryFn: () => fetchNativeAccount(profile.horizonUrl, address as string),
    enabled: Boolean(address),
    retry: false,
  });

  return (
    <>
      <header className="lucent-page-heading">
        <h1>{profile.label}</h1>
        <p>
          No Lucent branch is deployed on this network yet, so borrowing, the
          Stability Pool, and redemption are unavailable. You can connect a wallet
          and fund it with Friendbot.
        </p>
      </header>

      {!address ? (
        <Alert>
          <AlertTitle>Wallet disconnected</AlertTitle>
          <AlertDescription>
            <button type="button" className="underline" onClick={() => void connect()}>
              Connect wallet
            </button>{" "}
            to fund an account on {profile.label}.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card size="sm">
        <CardHeader>
          <CardTitle>Friendbot faucet</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {address ? (
            account.isLoading ? (
              <Skeleton className="h-16 w-full" />
            ) : account.error ? (
              <Alert variant="destructive">
                <AlertTitle>Horizon error</AlertTitle>
                <AlertDescription>{account.error.message}</AlertDescription>
              </Alert>
            ) : (
              <MetricList
                metrics={[
                  { label: "Address", value: shortAddress(address) },
                  {
                    label: "Account",
                    value: account.data?.exists ? "Funded" : "Does not exist yet",
                  },
                  {
                    label: "XLM balance",
                    value: account.data ? formatToken(account.data.xlm) : "0",
                  },
                ]}
              />
            )
          ) : (
            <p className="text-muted-foreground text-sm">
              Connect a wallet to see its balance and request funding.
            </p>
          )}

          <div>
            <Button
              type="button"
              disabled={!address || !profile.friendbotUrl || pending || Boolean(account.data?.exists)}
              onClick={() => {
                const friendbotUrl = profile.friendbotUrl;
                if (!address || !friendbotUrl) {
                  return;
                }
                const toastId = toastFunding();
                setPending(true);
                void fundAddress(friendbotUrl, address)
                  .then(async () => {
                    await account.refetch();
                    toastFunded(toastId);
                  })
                  .catch((cause: unknown) => {
                    toastFundFailed(
                      cause instanceof Error ? cause.message : String(cause),
                      toastId,
                    );
                  })
                  .finally(() => setPending(false));
              }}
            >
              {pending
                ? "Funding…"
                : account.data?.exists
                  ? "Already funded"
                  : "Fund with Friendbot"}
            </Button>
          </div>

          <p className="text-muted-foreground text-xs">
            Friendbot only creates new accounts. It cannot top up an account that
            already exists.
          </p>
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>Wallet network settings</CardTitle>
        </CardHeader>
        <CardContent>
          <NetworkDetails profile={profile} />
        </CardContent>
      </Card>
    </>
  );
}
