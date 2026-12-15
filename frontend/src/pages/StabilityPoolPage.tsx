import { useState } from "react";

import {
  simulateSpClaimCollateral,
  simulateSpProvide,
  simulateSpWithdraw,
} from "@/adapters/transactions.ts";
import { AssetAmountField } from "@/components/protocol/AssetAmountField.tsx";
import { ClaimCard } from "@/components/protocol/ClaimCard.tsx";
import { EnableStarUsd } from "@/components/protocol/EnableStarUsd.tsx";
import { LayerCard } from "@/components/protocol/LayerCard.tsx";
import { StabilityPoolSummary } from "@/components/protocol/StabilityPoolSummary.tsx";
import { TransactionPreview } from "@/components/protocol/TransactionPreview.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { parseToken } from "@/domain/format.ts";
import { isActionAvailable } from "@/domain/lifecycle.ts";
import { useTxFlow } from "@/hooks/useTxFlow.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function StabilityPoolPage() {
  const { config, address, branch, wallet, refresh } = useProtocol();
  const [mode, setMode] = useState<"deposit" | "withdraw">("deposit");
  const [amount, setAmount] = useState("100");
  const [claimGains, setClaimGains] = useState(true);
  const flow = useTxFlow(refresh, ["pool", mode, amount, claimGains]);
  const canClaim = wallet?.sp.canClaimStashed === true;
  const claimFlow = useTxFlow(refresh, ["stashed", canClaim, wallet?.sp.stashedCollateral.toString()]);
  const claiming = claimFlow.state.phase === "simulating" || claimFlow.state.phase === "confirm_in_wallet";

  const ctx = {
    lifecycle: branch?.lifecycle ?? "active",
    redeemable: branch?.redeemable ?? false,
    isFinalLiveVault: false,
    withdrawSafe: true,
    spFunded: Boolean(wallet && wallet.sp.compoundedDeposit > 0n),
  };

  return (
    <>
      <header className="lucent-page-heading">
        <h1>Stability Pool</h1>
        <p>Deposit starUSD to support liquidations, then track and claim protocol gains.</p>
      </header>
      <EnableStarUsd />
      {!isActionAvailable("sp_withdraw_claim", ctx) && mode === "withdraw" ? (
        <Alert>
          <AlertTitle>Withdraw/claim unavailable</AlertTitle>
          <AlertDescription>
            Stability Pool withdraw/claim is available in shutdown only when the position is funded.
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="order-2 lg:order-1">
          {branch ? <StabilityPoolSummary branch={branch} user={wallet?.sp} /> : null}
        </div>
        <div className="order-1 lg:order-2">
          <Tabs value={mode} onValueChange={(value) => setMode(value as "deposit" | "withdraw")}>
            <LayerCard>
              <LayerCard.Secondary>
                <TabsList aria-label="Stability Pool actions">
                  <TabsTrigger value="deposit">Deposit</TabsTrigger>
                  <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
                </TabsList>
              </LayerCard.Secondary>
              <LayerCard.Primary>
                <TabsContent value={mode} className="outline-none">
                  <TransactionPreview
                    embedded
                    state={flow.state}
                    onSimulate={() => {
                      if (!config || !address) {
                        return;
                      }
                      try {
                        const parsed = parseToken(amount);
                        void flow.simulate(() =>
                          mode === "deposit"
                            ? simulateSpProvide(config, address, parsed, claimGains)
                            : simulateSpWithdraw(config, address, parsed, claimGains),
                        );
                      } catch (error) {
                        void flow.simulate(async () => {
                          throw error instanceof Error ? error : new Error(String(error));
                        });
                      }
                    }}
                    onConfirm={() => void flow.confirm()}
                    onReset={flow.reset}
                    disableSubmit={!address || claiming}
                  >
                    <AssetAmountField
                      id="sp-amount"
                      label={mode === "deposit" ? "starUSD to deposit" : "starUSD to withdraw"}
                      asset="starUSD"
                      value={amount}
                      onChange={setAmount}
                      max={
                        mode === "deposit"
                          ? (wallet?.starUsd ?? null)
                          : (wallet?.sp.compoundedDeposit ?? null)
                      }
                    />
                    <div className="flex items-start gap-2">
                      <input
                        id="claim-gains"
                        type="checkbox"
                        checked={claimGains}
                        onChange={(event) => setClaimGains(event.target.checked)}
                      />
                      <Label htmlFor="claim-gains">
                        {claimGains
                          ? "Claim gains: take claimable XLM and starUSD yield now"
                          : "Compound starUSD yield and keep XLM gain claimable"}
                      </Label>
                    </div>
                    <p className="text-muted-foreground text-sm">
                      Yield and collateral have different treatment. Default withdraw UX claims
                      gains. Unchecking compounds starUSD yield and defers the XLM gain instead of
                      exposing a raw boolean.
                    </p>
                  </TransactionPreview>
                </TabsContent>
              </LayerCard.Primary>
            </LayerCard>
          </Tabs>
        </div>
      </div>
      {wallet && wallet.sp.stashedCollateral > 0n && !canClaim ? (
        <p className="text-muted-foreground text-sm">
          {wallet.sp.canClaimStashed === null
            ? "Could not verify your stashed XLM. Refresh to check again."
            : "To collect stashed XLM with an open deposit, select Withdraw, enter 0 and enable Claim gains."}
        </p>
      ) : null}
      {wallet && config && address && canClaim ? (
        <ClaimCard
          title="Claim stashed XLM"
          asset="XLM"
          amount={wallet.sp.stashedCollateral}
          description="Collect the XLM saved from your previous deposit."
          disabled={claiming || flow.state.phase === "simulating" || flow.state.phase === "confirm_in_wallet"}
          onClaim={() => {
            flow.reset();
            void claimFlow.simulate(() => simulateSpClaimCollateral(config, address)).then((ready) => {
              if (ready) void claimFlow.confirm();
            });
          }}
        />
      ) : null}
    </>
  );
}
