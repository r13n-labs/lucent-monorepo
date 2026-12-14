import { useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { rememberVault } from "@/adapters/known-vaults.ts";
import { parseTroveId } from "@/adapters/ordering-hint.ts";
import { simulateOpenVault } from "@/adapters/transactions.ts";
import { AssetAmountField } from "@/components/protocol/AssetAmountField.tsx";
import { EnableStarUsd } from "@/components/protocol/EnableStarUsd.tsx";
import { FundAccount } from "@/components/protocol/FundAccount.tsx";
import { RateField } from "@/components/protocol/RateField.tsx";
import { RiskPreview } from "@/components/protocol/RiskPreview.tsx";
import { TransactionPreview } from "@/components/protocol/TransactionPreview.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { parseToken, percentFromInput } from "@/domain/format.ts";
import { isActionAvailable } from "@/domain/lifecycle.ts";
import {
  annualInterestCost,
  collateralRatio,
  liquidationPrice,
  maxBorrowableIncrease,
  usdValue,
} from "@/domain/math.ts";
import { resolveMaximumUpfrontFee } from "@/domain/upfront-fee.ts";
import { useTxFlow } from "@/hooks/useTxFlow.ts";
import { useProtocol } from "@/state/protocol.tsx";

function minBigint(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function OpenVaultPage() {
  const { config, address, connect, connectAgent, agentAvailable, branch, wallet, refresh } =
    useProtocol();
  const navigate = useNavigate();
  const flow = useTxFlow(refresh);
  const [collateral, setCollateral] = useState("1500");
  const [borrowed, setBorrowed] = useState("100");
  const [rate, setRate] = useState("5");
  const [maxFee, setMaxFee] = useState("");

  const parsed = useMemo(() => {
    try {
      const coll = parseToken(collateral);
      const debt = parseToken(borrowed);
      const annualRate = percentFromInput(rate);
      // Blank fee cap accepts the protocol-quoted fee; risk preview uses 0 until set.
      const feeCap = resolveMaximumUpfrontFee(maxFee);
      const feeForRisk = maxFee.trim() === "" ? 0n : feeCap;
      return { coll, debt, annualRate, feeCap, feeForRisk };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [borrowed, collateral, maxFee, rate]);

  const maxCollateral = wallet?.spendableXlm ?? null;
  const maxBorrow = useMemo(() => {
    if (!branch || "error" in parsed) {
      return null;
    }
    const byCr = maxBorrowableIncrease(parsed.coll, 0n, branch.price, branch.mcr);
    const byCap =
      branch.debtCap > branch.totalDebt ? branch.debtCap - branch.totalDebt : 0n;
    const room = minBigint(byCr, byCap);
    return room > parsed.feeForRisk ? room - parsed.feeForRisk : 0n;
  }, [branch, parsed]);

  if (!config) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Local environment is not configured</AlertTitle>
      </Alert>
    );
  }

  const ctx = {
    lifecycle: branch?.lifecycle ?? "active",
    redeemable: branch?.redeemable ?? false,
    isFinalLiveVault: false,
    withdrawSafe: true,
    spFunded: true,
  };
  const canOpen = isActionAvailable("open_vault", ctx);

  return (
    <>
      <header className="lucent-page-heading">
        <h1>Open an XLM vault</h1>
        <p>Deposit XLM, choose how much starUSD to borrow, and review the projected risk.</p>
      </header>
      {!address ? (
        <Alert>
          <AlertTitle>Wallet disconnected</AlertTitle>
          <AlertDescription>
            <button type="button" className="underline" onClick={() => void connect()}>
              Connect wallet
            </button>
            {agentAvailable ? (
              <>
                {" "}
                or{" "}
                <button type="button" className="underline" onClick={() => void connectAgent()}>
                  start agent mode (local)
                </button>
              </>
            ) : null}{" "}
            to deposit XLM and borrow starUSD.
          </AlertDescription>
        </Alert>
      ) : null}
      <FundAccount />
      <EnableStarUsd />
      {!canOpen ? (
        <Alert variant="destructive">
          <AlertTitle>Opening is disabled</AlertTitle>
          <AlertDescription>
            {branch?.lifecycle === "shutdown"
              ? "The branch is shutdown."
              : "New debt is paused; repayment and safe collateral management remain available."}
          </AlertDescription>
        </Alert>
      ) : null}
      <TransactionPreview
        title="Open vault"
        state={flow.state}
        onSimulate={() => {
          if (!address || "error" in parsed) {
            return;
          }
          void flow.simulate(() =>
            simulateOpenVault(config, address, {
              collateral: parsed.coll,
              borrowed: parsed.debt,
              annualRate: parsed.annualRate,
              maximumUpfrontFee: parsed.feeCap,
            }),
          );
        }}
        onConfirm={() => {
          void (async () => {
            const submitted = await flow.confirm();
            const id = parseTroveId(submitted?.result) ?? parseTroveId(flow.peekSimulation());
            if (address && id !== null) {
              rememberVault(config.network.name, address, id);
              navigate(`/vaults/xlm/${id}`);
            }
          })();
        }}
        onReset={flow.reset}
        disableSubmit={!address || !canOpen || Boolean(wallet && !wallet.trustlineEnabled)}
      >
        <AssetAmountField
          id="open-coll"
          label="XLM collateral to deposit"
          asset="XLM"
          value={collateral}
          onChange={setCollateral}
          max={maxCollateral}
        />
        <AssetAmountField
          id="open-borrow"
          label="starUSD to receive"
          asset="starUSD"
          value={borrowed}
          onChange={setBorrowed}
          max={maxBorrow}
        />
        <RateField
          id="open-rate"
          label="Annual interest rate (%)"
          value={rate}
          onChange={setRate}
        />
        <details className="rounded-xl bg-[var(--lucent-material-stage)] px-3 py-2">
          <summary className="text-muted-foreground cursor-pointer text-sm font-medium">
            Advanced
          </summary>
          <div className="mt-3 flex flex-col gap-2.5">
            <AssetAmountField
              id="open-fee"
              label="Maximum upfront fee"
              asset="starUSD"
              value={maxFee}
              onChange={setMaxFee}
              description="Leave blank to accept the protocol-quoted upfront fee."
            />
            <p className="text-muted-foreground text-xs">
              Batch manager is omitted from this basic flow.
            </p>
          </div>
        </details>
        {!("error" in parsed) && branch ? (
          <RiskPreview
            collateral={parsed.coll}
            debt={parsed.debt + parsed.feeForRisk}
            ratio={collateralRatio(parsed.coll, parsed.debt + parsed.feeForRisk, branch.price)}
            mcr={branch.mcr}
            ccr={branch.ccr}
            liqPrice={liquidationPrice(parsed.coll, parsed.debt + parsed.feeForRisk, branch.mcr)}
            annualCost={annualInterestCost(parsed.debt + parsed.feeForRisk, parsed.annualRate)}
            usd={usdValue(parsed.coll, branch.price)}
          />
        ) : (
          <p className="text-destructive text-sm">{"error" in parsed ? parsed.error : null}</p>
        )}
      </TransactionPreview>
    </>
  );
}
