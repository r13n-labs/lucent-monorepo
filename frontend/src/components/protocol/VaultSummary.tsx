import type { LatestTroveView } from "@/adapters/query.ts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { vaultDetailMetrics, vaultHeroStats } from "@/domain/vault-display.ts";

import { InfoHint } from "./InfoHint.tsx";
import { LabelWithHint } from "./LabelWithHint.tsx";
import { MetricList } from "./MetricList.tsx";

export function VaultSummary({
  vault,
  price,
  mcr,
}: {
  vault: LatestTroveView;
  price: bigint;
  mcr: bigint;
}) {
  const hero = vaultHeroStats(vault, price, mcr);

  return (
    <Card className="lucent-position-summary">
      <CardHeader className="flex flex-row flex-wrap items-center gap-2">
        <CardTitle>Vault #{vault.id}</CardTitle>
        <Badge variant="outline">{vault.status}</Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="lucent-stat-strip" aria-label="Position totals">
          <div className="lucent-stat">
            <p className="lucent-stat-label">
              Collateral
              <InfoHint label="Collateral">
                XLM locked in this vault, including pending redistribution gains.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{hero.collateral}</p>
            <p className="lucent-stat-detail">≈ {hero.collateralUsd}</p>
          </div>
          <div className="lucent-stat">
            <p className="lucent-stat-label">
              Debt
              <InfoHint label="Debt">
                starUSD this vault owes, including accrued interest and fees.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{hero.debt}</p>
            <p className="lucent-stat-detail">starUSD borrowed</p>
          </div>
          <div className="lucent-stat">
            <p className="lucent-stat-label">
              Collateral ratio
              <InfoHint label="Collateral ratio">
                Collateral value divided by debt at the current price feed quote. Higher
                is safer.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{hero.collateralRatio}</p>
            <p className="lucent-stat-detail">Current health</p>
          </div>
        </div>

        <dl className="lucent-metrics grid gap-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Interest rate"
                hint="Interest rate charged on this vault’s debt, expressed annually."
              />
            </dt>
            <dd className="font-medium">{hero.interestRate}</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Liquidation price"
                hint="XLM price at which this vault would reach the minimum collateral ratio."
              />
            </dt>
            <dd className="font-medium">{hero.liquidationPrice}</dd>
          </div>
        </dl>

        <details className="rounded-xl bg-[var(--lucent-material-stage)] px-4 py-3">
          <summary className="text-muted-foreground cursor-pointer text-sm font-medium">
            More position details
          </summary>
          <div className="mt-4">
            <MetricList metrics={vaultDetailMetrics(vault)} />
          </div>
        </details>
      </CardContent>
    </Card>
  );
}
