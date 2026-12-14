import type { BranchSnapshot, DepositorView } from "@/adapters/query.ts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatStarUsd, formatToken } from "@/domain/format.ts";

import { InfoHint } from "./InfoHint.tsx";
import { LabelWithHint } from "./LabelWithHint.tsx";
import { MetricList } from "./MetricList.tsx";

export function StabilityPoolSummary({
  branch,
  user,
}: {
  branch: BranchSnapshot;
  user?: DepositorView;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center gap-2">
        <CardTitle>Pool overview</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="lucent-stat-strip" aria-label="Stability Pool totals">
          <div className="lucent-stat">
            <p className="lucent-stat-label">
              Total deposits
              <InfoHint label="Total deposits">
                All starUSD currently deposited in the Stability Pool for this market.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{formatStarUsd(branch.spDeposits)}</p>
            <p className="lucent-stat-detail">starUSD in pool</p>
          </div>
          <div className="lucent-stat">
            <p className="lucent-stat-label">
              Your deposit
              <InfoHint label="Your deposit">
                Your Stability Pool deposit after compounding yield and liquidations.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">
              {user ? formatStarUsd(user.compoundedDeposit) : "—"}
            </p>
            <p className="lucent-stat-detail">
              {user ? "starUSD compounded" : "Connect wallet"}
            </p>
          </div>
          <div className="lucent-stat">
            <p className="lucent-stat-label">
              Pool XLM
              <InfoHint label="Pool XLM">
                XLM held by the pool from liquidations, available to depositors.
              </InfoHint>
            </p>
            <p className="lucent-stat-value">{formatToken(branch.spCollateral)}</p>
            <p className="lucent-stat-detail">From liquidations</p>
          </div>
        </div>

        <dl className="lucent-metrics grid gap-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Claimable XLM"
                hint="Liquidation collateral you can claim from the pool right now."
              />
            </dt>
            <dd className="font-medium">
              {user ? formatToken(user.collateralGain) : "—"}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt>
              <LabelWithHint
                label="Claimable yield"
                hint="starUSD yield you can claim from the pool right now."
              />
            </dt>
            <dd className="font-medium">
              {user ? `${formatStarUsd(user.yieldGain)} starUSD` : "—"}
            </dd>
          </div>
        </dl>

        <details className="rounded-xl bg-[var(--lucent-material-stage)] px-4 py-3">
          <summary className="text-muted-foreground cursor-pointer text-sm font-medium">
            More pool details
          </summary>
          <div className="mt-4">
            <MetricList
              metrics={[
                {
                  label: "Minimum protected reserve",
                  value: formatStarUsd(branch.minSpBalance),
                  hint: "Lowest pool balance the protocol keeps as a protected reserve.",
                },
                {
                  label: "Stashed XLM collateral",
                  value: user ? formatToken(user.stashedCollateral) : "—",
                  hint: "XLM set aside for you when a withdraw deferred collateral gains.",
                },
              ]}
            />
          </div>
        </details>
      </CardContent>
    </Card>
  );
}
