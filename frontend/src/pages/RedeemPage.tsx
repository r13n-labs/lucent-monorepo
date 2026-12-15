import { useMemo, useState } from "react";

import { simulateRedeem } from "@/adapters/transactions.ts";
import { AssetAmountField } from "@/components/protocol/AssetAmountField.tsx";
import { EnableStarUsd } from "@/components/protocol/EnableStarUsd.tsx";
import { TransactionPreview } from "@/components/protocol/TransactionPreview.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { formatPercent, parseToken, percentFromInput } from "@/domain/format.ts";
import {
  formatRedemptionPreview,
  formatRedemptionQuotePrice,
} from "@/domain/redemption-preview.ts";
import { isActionAvailable } from "@/domain/lifecycle.ts";
import { useTxFlow } from "@/hooks/useTxFlow.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function RedeemPage() {
  const { config, address, branch, wallet, refresh } = useProtocol();
  const [amount, setAmount] = useState("20");
  const [fee, setFee] = useState("100");

  const ctx = {
    lifecycle: branch?.lifecycle ?? "active",
    redeemable: branch?.redeemable ?? false,
    isFinalLiveVault: false,
    withdrawSafe: true,
    spFunded: true,
  };
  const canRedeem = isActionAvailable("normal_redemption", ctx);
  const flow = useTxFlow(refresh, ["redeem", amount, fee, canRedeem]);

  const parsed = useMemo(() => {
    try {
      return { amount: parseToken(amount), fee: percentFromInput(fee) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [amount, fee]);

  const redemptionLines =
    flow.state.simulation === undefined
      ? null
      : formatRedemptionPreview(flow.state.simulation);

  return (
    <>
      <header className="lucent-page-heading">
        <h1>Redeem starUSD</h1>
        <p>Exchange starUSD for collateral at the simulated protocol price and fee.</p>
      </header>
      <EnableStarUsd />
      {branch?.lifecycle === "shutdown" ? (
        <Alert variant="destructive">
          <AlertTitle>Shutdown</AlertTitle>
          <AlertDescription>
            Normal redemption is not available during shutdown. Urgent redemption is out of
            this first scaffold and is not offered here.
          </AlertDescription>
        </Alert>
      ) : null}
      {!canRedeem && branch?.lifecycle !== "shutdown" ? (
        <Alert>
          <AlertTitle>Not redeemable</AlertTitle>
          <AlertDescription>
            Hide/disable normal redemption while the branch is not redeemable.
          </AlertDescription>
        </Alert>
      ) : null}
      <TransactionPreview
        title="Normal redemption"
        state={flow.state}
        onSimulate={() => {
          if (!config || !address || "error" in parsed) {
            return;
          }
          void flow.simulate(() =>
            simulateRedeem(config, address, parsed.amount, parsed.fee),
          );
        }}
        onConfirm={() => void flow.confirm()}
        onReset={flow.reset}
        disableSubmit={!address || !canRedeem || "error" in parsed}
      >
        <p className="text-sm">
          Lucent processes a bounded amount per transaction. The actual redemption may be
          smaller than requested, with unused starUSD refunded. After success, continue
          redemption if remaining wallet intent was not completed.
        </p>
        {branch ? (
          <p className="text-muted-foreground text-sm">
            Redemption price {formatRedemptionQuotePrice(branch.redemptionPrice)}.
            Quoted redemption is simulated immediately before signature.
          </p>
        ) : null}
        <AssetAmountField
          id="redeem-amount"
          label="starUSD to redeem"
          asset="starUSD"
          value={amount}
          onChange={setAmount}
          max={wallet?.starUsd ?? null}
        />
        <AssetAmountField
          id="redeem-fee"
          label="Maximum redemption fee (%)"
          asset="%"
          value={fee}
          onChange={setFee}
        />
        {redemptionLines ? (
          <ul className="text-sm">
            {redemptionLines.map((line) => (
              <li key={line.label}>
                {line.label}: {line.value}
              </li>
            ))}
          </ul>
        ) : null}
        {!("error" in parsed) ? (
          <p className="text-muted-foreground text-sm">
            Fee cap {formatPercent(parsed.fee)}%.
          </p>
        ) : (
          <p className="text-destructive text-sm">{parsed.error}</p>
        )}
      </TransactionPreview>
    </>
  );
}
