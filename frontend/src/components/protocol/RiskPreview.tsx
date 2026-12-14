import { Badge } from "@/components/ui/badge";
import { formatPercent, formatStarUsd, formatToken, formatUsd } from "@/domain/format.ts";
import { riskBand } from "@/domain/math.ts";
import { RATE_SCALE } from "@/domain/precision.ts";

export function RiskPreview({
  collateral,
  debt,
  ratio,
  mcr,
  ccr,
  liqPrice,
  annualCost,
  usd,
}: {
  collateral: bigint;
  debt: bigint;
  ratio: bigint;
  mcr: bigint;
  ccr: bigint;
  liqPrice: bigint;
  annualCost: bigint;
  usd: bigint;
}) {
  const band = riskBand(ratio, mcr, ccr);
  const risk = band === "Safer" ? "safe" : band === "Moderate" ? "caution" : "danger";
  return (
    <section className="lucent-risk" data-risk={risk} aria-label="Projected position risk">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={band === "Near liquidation" ? "destructive" : "secondary"}>
          {band}
        </Badge>
        <p className="text-sm">
          Collateral ratio {formatPercent(ratio)}% (MCR {formatPercent(mcr)}%)
        </p>
      </div>
      <ul className="lucent-risk-list text-muted-foreground text-sm">
        <li>XLM deposited: {formatToken(collateral)}</li>
        <li>Total debt: {formatStarUsd(debt)} starUSD</li>
        <li>
          Liquidation price: {formatUsd(liqPrice)} USD / XLM (scale {RATE_SCALE.toString(10)})
        </li>
        <li>Estimated annual interest: {formatStarUsd(annualCost)} starUSD</li>
        <li>Collateral USD value: {formatUsd(usd)}</li>
      </ul>
    </section>
  );
}
