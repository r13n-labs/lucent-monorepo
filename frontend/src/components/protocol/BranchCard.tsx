import { Link } from "react-router";

import type { BranchSnapshot, WalletSnapshot } from "@/adapters/query.ts";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { formatPercent, formatStarUsd, formatToken, formatUsd } from "@/domain/format.ts";
import { branchStatusLabel } from "@/domain/lifecycle.ts";
import { usdValue } from "@/domain/math.ts";
import { RATE_SCALE } from "@/domain/precision.ts";

import { InfoHint } from "./InfoHint.tsx";
import { LabelWithHint } from "./LabelWithHint.tsx";
import { MetalAction } from "./MetalAction.tsx";

export function BranchCard({
  snapshot,
  wallet,
  connected,
  onConnect,
}: {
  snapshot: BranchSnapshot;
  wallet?: WalletSnapshot;
  connected: boolean;
  onConnect: () => void;
}) {
  const capPercent = Number((snapshot.debtCapUsage * 100n) / RATE_SCALE);
  const branchStatus = branchStatusLabel(snapshot.lifecycle);
  const collateralUsd = formatUsd(usdValue(snapshot.vaultCollateral, snapshot.price));
  const owned = wallet?.knownVaults.filter((vault) => vault.owner === wallet.address) ?? [];
  let action: { label: string; to?: string; onClick?: () => void; disabled?: boolean };
  if (!connected) {
    action = { label: "Connect wallet", onClick: onConnect };
  } else if (snapshot.lifecycle === "shutdown") {
    action = { label: "View unwind options", to: "/vaults/xlm" };
  } else if (snapshot.lifecycle === "mint_paused") {
    action = {
      label: "Open XLM vault",
      to: "/vaults/xlm/new",
      disabled: true,
    };
  } else if (owned.length > 0) {
    action = { label: "Open another", to: "/vaults/xlm/new" };
  } else {
    action = { label: "Open XLM vault", to: "/vaults/xlm/new" };
  }

  const primaryAction = action.to ? (
    <Button
      nativeButton={false}
      render={<Link to={action.to} />}
      disabled={action.disabled}
    >
      {action.label}
    </Button>
  ) : (
    <Button type="button" onClick={action.onClick}>
      {action.label}
    </Button>
  );

  return (
    <Card className="lucent-vault-card">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>Native XLM</CardTitle>
              <Badge variant="outline">{branchStatus}</Badge>
            </div>
            <CardDescription>Borrow starUSD against XLM collateral</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2 py-1">
            <MetalAction>{primaryAction}</MetalAction>
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="lucent-stat-strip" aria-label="Market totals">
          <div className="lucent-stat">
            <p className="lucent-stat-label inline-flex items-center gap-1">
              Total collateral
              <InfoHint label="Total collateral">
                XLM currently locked across all open vaults in this market.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{formatToken(snapshot.vaultCollateral)} XLM</p>
            <p className="lucent-stat-detail">≈ {collateralUsd} USD</p>
          </div>
          <div className="lucent-stat">
            <p className="lucent-stat-label inline-flex items-center gap-1">
              Borrowed starUSD
              <InfoHint label="Borrowed starUSD">
                Total starUSD debt owed by every vault in this market.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{formatStarUsd(snapshot.totalDebt)}</p>
            <p className="lucent-stat-detail">Across all vaults</p>
          </div>
          <div className="lucent-stat">
            <p className="lucent-stat-label inline-flex items-center gap-1">
              Collateral ratio
              <InfoHint label="Collateral ratio">
                Market-wide collateral value divided by total debt. Higher ratios
                mean the system has more buffer against price drops.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{formatPercent(snapshot.tcr)}%</p>
            <p className="lucent-stat-detail">System-wide</p>
          </div>
        </div>

        <dl className="lucent-metrics grid gap-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="XLM price"
                hint="Price feed quote used to value XLM collateral in USD terms."
              />
            </dt>
            <dd className="font-medium">{formatUsd(snapshot.price)} USD / XLM</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Minimum collateral ratio"
                hint="Lowest collateral ratio a healthy vault may keep. Falling below this risks liquidation."
              />
            </dt>
            <dd className="font-medium">{formatPercent(snapshot.mcr)}%</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Active vaults"
                hint="Number of open vaults currently tracked in this market."
              />
            </dt>
            <dd className="font-medium">{snapshot.activeVaults.toString(10)}</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Stability Pool"
                hint="starUSD deposited to absorb liquidations. Depositors can earn collateral and yield."
              />
            </dt>
            <dd className="font-medium">{formatStarUsd(snapshot.spDeposits)} starUSD</dd>
          </div>
        </dl>

        <div className="lucent-capacity">
          <div className="lucent-capacity-label">
            <LabelWithHint
              label="Debt-cap usage"
              hint="How much of this market’s maximum borrowable starUSD is already in use."
              className="text-muted-foreground inline-flex items-center gap-1 text-xs"
            />
            <span>{formatPercent(snapshot.debtCapUsage)}%</span>
          </div>
          <Progress value={Math.min(100, capPercent)} aria-label="Debt-cap usage" />
        </div>

        {snapshot.lifecycle === "mint_paused" ? (
          <p className="text-sm">
            Opening is disabled while minting is paused. Existing vaults can still
            be managed safely.
          </p>
        ) : null}

        <p>
          <Button
            variant="link"
            nativeButton={false}
            render={<Link to="/vaults/xlm" />}
          >
            View XLM market details
          </Button>
        </p>
      </CardContent>
    </Card>
  );
}
