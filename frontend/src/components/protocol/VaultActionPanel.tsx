import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { rememberVault } from "@/adapters/known-vaults.ts";
import type { LatestTroveView } from "@/adapters/query.ts";
import { simulateAdjustVault, simulateCloseVault } from "@/adapters/transactions.ts";
import { AssetAmountField } from "@/components/protocol/AssetAmountField.tsx";
import { LayerCard } from "@/components/protocol/LayerCard.tsx";
import { RateField } from "@/components/protocol/RateField.tsx";
import { TransactionPreview } from "@/components/protocol/TransactionPreview.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatStarUsd, formatToken, parseToken, percentFromInput } from "@/domain/format.ts";
import {
  actionUnavailableReason,
  isActionAvailable,
  vaultManageModes,
  type ActionContext,
  type ProtocolAction,
  type VaultManageMode,
} from "@/domain/lifecycle.ts";
import { maxBorrowableIncrease, maxWithdrawableCollateral } from "@/domain/math.ts";
import { resolveMaximumUpfrontFee } from "@/domain/upfront-fee.ts";
import { useTxFlow } from "@/hooks/useTxFlow.ts";
import { useProtocol } from "@/state/protocol.tsx";

function minBigint(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

type Mode = VaultManageMode;

const modeAction: Record<Mode, ProtocolAction> = {
  deposit: "deposit_collateral",
  withdraw: "withdraw_collateral",
  borrow: "borrow_more",
  repay: "repay_debt",
  rate: "change_rate",
  close: "close_vault",
};

export function VaultActionPanel({
  vault,
  ctx,
  className,
}: {
  vault: LatestTroveView;
  ctx: ActionContext;
  className?: string;
}) {
  const { config, address, refresh, wallet, branch } = useProtocol();
  const navigate = useNavigate();
  const flow = useTxFlow(refresh);
  const allowedModes = vaultManageModes(vault.status);
  const [mode, setMode] = useState<Mode>(allowedModes[0] ?? "deposit");
  const [amount, setAmount] = useState("");
  const [rate, setRate] = useState("5");
  const [maxFee, setMaxFee] = useState("");
  // Full precision plus 0.01 starUSD for interest accrued before inclusion;
  // the contract refunds any unused amount.
  const closeNeeded = vault.entireDebt + 100_000n;
  const [closeMax, setCloseMax] = useState(formatToken(closeNeeded));

  useEffect(() => {
    setCloseMax(formatToken(closeNeeded));
  }, [closeNeeded]);

  const currentMode = allowedModes.includes(mode) ? mode : (allowedModes[0] ?? "deposit");
  const reason = actionUnavailableReason(modeAction[currentMode], ctx);
  const owner = Boolean(address && vault.owner === address);

  const maxAmount = useMemo(() => {
    switch (currentMode) {
      case "deposit":
        return wallet?.spendableXlm ?? null;
      case "withdraw":
        if (!branch) {
          return null;
        }
        return maxWithdrawableCollateral(
          vault.entireCollateral,
          vault.entireDebt,
          branch.price,
          branch.mcr,
        );
      case "borrow": {
        if (!branch) {
          return null;
        }
        const byCr = maxBorrowableIncrease(
          vault.entireCollateral,
          vault.entireDebt,
          branch.price,
          branch.mcr,
        );
        const byCap =
          branch.debtCap > branch.totalDebt ? branch.debtCap - branch.totalDebt : 0n;
        const room = minBigint(byCr, byCap);
        // Only reserve headroom when the user set an explicit fee cap.
        let feeHeadroom = 0n;
        try {
          feeHeadroom = maxFee.trim() === "" ? 0n : parseToken(maxFee);
        } catch {
          feeHeadroom = 0n;
        }
        return room > feeHeadroom ? room - feeHeadroom : 0n;
      }
      case "repay":
        if (!wallet) {
          return null;
        }
        // Full repayment closes the vault when the wallet covers it; otherwise
        // adjust_trove must leave the minimum debt.
        if (wallet.starUsd >= closeNeeded) {
          return vault.entireDebt;
        }
        return branch ? minBigint(wallet.starUsd, vault.entireDebt - minBigint(vault.entireDebt, branch.minDebt)) : null;
      case "close":
        // Debt plus the interest buffer; signing more only moves extra starUSD
        // through the contract before it is refunded.
        return wallet ? minBigint(wallet.starUsd, closeNeeded) : null;
      default:
        return null;
    }
  }, [branch, closeNeeded, currentMode, maxFee, vault.entireCollateral, vault.entireDebt, wallet]);

  const parsed = useMemo(() => {
    try {
      return {
        amount: amount.trim() === "" ? 0n : parseToken(amount),
        rate: percentFromInput(rate),
        maxFee: resolveMaximumUpfrontFee(maxFee),
        closeMax: closeMax.trim() === "" ? 0n : parseToken(closeMax),
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [amount, closeMax, maxFee, rate]);

  // adjust_trove cannot repay everything (minimum debt), so a full repayment
  // from the Repay tab closes the vault instead.
  const closes =
    currentMode === "close" ||
    (currentMode === "repay" && !("error" in parsed) && parsed.amount >= vault.entireDebt);

  if (!config || !address) {
    return (
      <LayerCard className={className}>
        <p className="text-sm">Connect the vault owner wallet to manage this vault.</p>
      </LayerCard>
    );
  }

  if (allowedModes.length === 0) {
    return (
      <LayerCard className={className}>
        <p className="text-sm">
          This vault is {vault.status} and cannot be managed as an active vault.
        </p>
      </LayerCard>
    );
  }

  return (
    <div className={className}>
      {vault.status === "Zombie" ? (
        <Alert className="mb-4">
          <AlertTitle>Zombie vault</AlertTitle>
          <AlertDescription>
            Redemption left this vault below the active minimum. Restore Active
            requirements by borrowing enough, or close when funded. Actions that
            cannot restore a valid Active state are hidden.
          </AlertDescription>
        </Alert>
      ) : null}
      <Tabs value={currentMode} onValueChange={(value) => setMode(value as Mode)}>
        <LayerCard>
          <LayerCard.Secondary>
            <TabsList aria-label="Vault actions">
              {allowedModes.includes("deposit") ? (
                <TabsTrigger value="deposit">Deposit</TabsTrigger>
              ) : null}
              {allowedModes.includes("withdraw") ? (
                <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
              ) : null}
              {allowedModes.includes("borrow") ? (
                <TabsTrigger value="borrow">Borrow</TabsTrigger>
              ) : null}
              {allowedModes.includes("repay") ? (
                <TabsTrigger value="repay">Repay</TabsTrigger>
              ) : null}
              {allowedModes.includes("rate") ? (
                <TabsTrigger value="rate">Rate</TabsTrigger>
              ) : null}
              {allowedModes.includes("close") ? (
                <TabsTrigger value="close">Close</TabsTrigger>
              ) : null}
            </TabsList>
          </LayerCard.Secondary>
          <LayerCard.Primary>
            <TabsContent value={currentMode} className="outline-none">
              {!owner ? (
                <Alert variant="destructive" className="mb-4">
                  <AlertTitle>Wrong owner</AlertTitle>
                  <AlertDescription>
                    Connect the current vault owner or approve the requested wallet action.
                  </AlertDescription>
                </Alert>
              ) : null}
              {reason ? (
                <Alert className="mb-4">
                  <AlertTitle>Action unavailable</AlertTitle>
                  <AlertDescription>{reason}</AlertDescription>
                </Alert>
              ) : null}
              <TransactionPreview
                embedded
                state={flow.state}
                onSimulate={() => {
                  if ("error" in parsed) {
                    return;
                  }
                  void flow.simulate(async () => {
                    if (closes) {
                      const cap = currentMode === "close" ? parsed.closeMax : closeNeeded;
                      return simulateCloseVault(config, address, vault.id, cap);
                    }
                    return simulateAdjustVault(config, address, {
                      troveId: vault.id,
                      collateralDeposit: currentMode === "deposit" ? parsed.amount : 0n,
                      collateralWithdrawal: currentMode === "withdraw" ? parsed.amount : 0n,
                      debtIncrease: currentMode === "borrow" ? parsed.amount : 0n,
                      debtRepayment: currentMode === "repay" ? parsed.amount : 0n,
                      newAnnualRate: currentMode === "rate" ? parsed.rate : undefined,
                      maximumUpfrontFee: parsed.maxFee,
                    });
                  });
                }}
                onConfirm={() => {
                  void (async () => {
                    const submitted = await flow.confirm();
                    if (!submitted) {
                      return;
                    }
                    if (closes) {
                      navigate("/vaults/xlm");
                    } else if (address) {
                      rememberVault(config.network.name, address, vault.id);
                    }
                  })();
                }}
                onReset={flow.reset}
                disableSubmit={
                  !owner || Boolean(reason) || !isActionAvailable(modeAction[currentMode], ctx)
                }
                destructive={closes}
                confirmLabel={closes ? "Confirm close in wallet" : undefined}
              >
                {currentMode === "close" ? (
                  <div className="flex flex-col gap-3">
                    <p className="text-sm">
                      Minimum debt for an open vault: {branch ? formatStarUsd(branch.minDebt) : "—"}{" "}
                      starUSD, so repaying everything means closing. starUSD needed to close:{" "}
                      {formatToken(closeNeeded)} (entire debt incl. upfront fee and interest, more
                      than was minted). Wallet balance: {wallet ? formatToken(wallet.starUsd) : "—"}. The signed
                      maximum can exceed finalized debt because interest changes with ledger
                      time; unused custody is refunded atomically. Closing burns the vault NFT.
                    </p>
                    <AssetAmountField
                      id="close-max"
                      label="Maximum starUSD to burn"
                      asset="starUSD"
                      value={closeMax}
                      onChange={setCloseMax}
                      max={maxAmount}
                    />
                  </div>
                ) : currentMode === "rate" ? (
                  <RateField
                    id="new-rate"
                    label="New annual interest rate (%)"
                    value={rate}
                    onChange={setRate}
                  />
                ) : (
                  <AssetAmountField
                    id="adjust-amount"
                    label={
                      currentMode === "deposit" || currentMode === "withdraw"
                        ? "XLM amount"
                        : "starUSD amount"
                    }
                    asset={
                      currentMode === "deposit" || currentMode === "withdraw" ? "XLM" : "starUSD"
                    }
                    value={amount}
                    onChange={setAmount}
                    error={"error" in parsed ? parsed.error : undefined}
                    max={maxAmount}
                    description={
                      currentMode === "repay" && branch
                        ? `Vaults keep at least ${formatStarUsd(branch.minDebt)} starUSD of debt. Entering the full debt (${formatToken(closeNeeded)}) closes the vault and returns your XLM.`
                        : undefined
                    }
                  />
                )}
                {currentMode === "repay" && closes ? (
                  <Alert>
                    <AlertTitle>This repays the full debt and closes the vault</AlertTitle>
                    <AlertDescription>
                      Your XLM collateral is returned and the vault NFT is burned.
                    </AlertDescription>
                  </Alert>
                ) : null}
                {currentMode === "borrow" || currentMode === "rate" ? (
                  <details className="rounded-xl bg-[var(--lucent-material-stage)] px-3 py-2">
                    <summary className="text-muted-foreground cursor-pointer text-sm font-medium">
                      Advanced
                    </summary>
                    <div className="mt-3">
                      <AssetAmountField
                        id="max-fee"
                        label="Maximum upfront fee"
                        asset="starUSD"
                        value={maxFee}
                        onChange={setMaxFee}
                        description="Leave blank to accept the protocol-quoted upfront fee."
                      />
                    </div>
                  </details>
                ) : null}
              </TransactionPreview>
            </TabsContent>
          </LayerCard.Primary>
        </LayerCard>
      </Tabs>
    </div>
  );
}
