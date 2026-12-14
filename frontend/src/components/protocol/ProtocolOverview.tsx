import { useQuery } from "@tanstack/react-query";

import { viewMethod } from "@/adapters/clients.ts";
import { indexerQuery } from "@/adapters/indexer.ts";
import { fetchPriceFeedQuote } from "@/adapters/price-feed.ts";
import { unwrapHostValue } from "@/adapters/ordering-hint.ts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { SanitizedDeployment } from "@/config/types.ts";
import { formatPercent, formatStarUsd, formatUsd, parseI128 } from "@/domain/format.ts";
import { useProtocol } from "@/state/protocol.tsx";

const HISTORY = `{
  branches { nodes { interestMinted stabilityPoolYieldMinted routerMinted } }
  protocolEvents(first: 20, orderBy: LEDGER_DESC, filter: { or: [
    { eventKey: { startsWith: "risk/" } }, { eventKey: { startsWith: "upgrade/" } },
    { eventKey: { startsWith: "minting/" } }, { eventKey: { startsWith: "branch/" } } ] }) {
    nodes { eventKey timestamp }
  }
}`;
type History = {
  branches: { nodes: Record<string, string>[] };
  protocolEvents: { nodes: { eventKey: string; timestamp: string }[] };
};
type Price = { price: unknown; updated_at: unknown };

async function load(config: SanitizedDeployment) {
  const c = config.contracts;
  const read = (id: string, method: string) =>
    viewMethod<unknown>(config, id, method).then(unwrapHostValue).catch(() => undefined);
  const [deposits, gains, yieldOwed, lastGood, source, risk, history] = await Promise.all([
    read(c.stability_pool, "total_deposits"),
    read(c.stability_pool, "collateral_balance"),
    read(c.stability_pool, "yield_pending"),
    read(c.price_feed, "last_good_price") as Promise<Price | undefined>,
    config.flags.mock_oracle ? undefined : fetchPriceFeedQuote(config).catch(() => null),
    read(c.branch_manager, "risk_parameters") as Promise<Record<string, unknown> | undefined>,
    indexerQuery<History>(config, HISTORY, {}).catch(() => undefined),
  ]);
  // The adapter rejects source prices older than maxAge, so flag them.
  const sourceStale = source?.mode ? source.mode === "Terminal" : source ? Date.now() / 1000 - source.timestamp > source.maxAge : false;
  return { deposits, gains, yieldOwed, lastGood, source, sourceStale, risk, history };
}

const starUsd = (value: unknown) => (value === undefined ? "—" : `${formatStarUsd(parseI128(value))} starUSD`);
const percent = (value: unknown) => (value === undefined ? "—" : `${formatPercent(parseI128(value))}%`);
const usd = (value?: Price) => (value ? `$${formatUsd(parseI128(value.price))}` : "—");
const at = (value?: Price) =>
  value
    ? `${new Date(Number(value.updated_at) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).replace(",", "")} UTC`
    : undefined;

type Row = [label: string, value: string, detail?: string];

function Panel({ title, rows }: { title: string; rows: Row[] }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-sm">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="lucent-metrics flex flex-col gap-2 text-sm">
          {rows.map(([label, value, detail]) => (
            <div key={label} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground whitespace-nowrap">{label}</dt>
              <dd className="text-right font-medium">
                {value}
                {detail ? <span className="text-muted-foreground block text-xs font-normal">{detail}</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

/** Protocol state shown above the Troves explorer. */
export function ProtocolOverview() {
  const { config } = useProtocol();
  const { data } = useQuery({
    queryKey: ["protocol-overview", config?.fingerprint],
    queryFn: () => load(config!),
    enabled: Boolean(config),
    refetchInterval: 30_000,
  });
  if (!data) {
    return null;
  }
  const revenue = data.history?.branches.nodes[0];
  const changes = data.history?.protocolEvents.nodes ?? [];
  const risk = data.risk;
  const source = data.source
    ? { price: data.source.price, updated_at: data.source.timestamp }
    : undefined;
  const priceFeedRows: Row[] = config?.flags.mock_oracle
    ? [["Branch (test oracle)", usd(data.lastGood), at(data.lastGood)]]
    : [
        [
          data.source?.mode ? "Valuation price" : "Reflector (live)",
          usd(source),
          source && data.sourceStale && !data.source?.mode
            ? `${at(source)} · stale, over ${Math.round(data.source!.maxAge / 60)} min`
            : at(source),
        ],
        ...(data.source?.mode ? [
          ["Redemption price", `$${formatUsd(data.source.redemptionPrice!)}`],
          ["Price feed status", ({Single: "One source configured", PrimaryOnly: "Reflector only", SecondaryOnly: "RedStone only", DualAgreed: "Both sources · within 2%", DualDiverged: "Both sources · over 2%", Terminal: "Shutdown"} as Record<string, string>)[data.source.mode] ?? data.source.mode],
        ] as Row[] : []),
        ["Last used by branch", usd(data.lastGood), at(data.lastGood)],
      ];

  return (
    <section aria-label="Protocol overview" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Panel
        title="Stability Pool"
        rows={[
          ["Deposits", starUsd(data.deposits)],
          ["Collateral gains", data.gains === undefined ? "—" : `${formatStarUsd(parseI128(data.gains))} XLM`],
          ["Yield pending", starUsd(data.yieldOwed)],
        ]}
      />
      <Panel
        title="Revenue (since indexer start)"
        rows={[
          ["Interest minted", starUsd(revenue?.interestMinted)],
          ["To Stability Pool", starUsd(revenue?.stabilityPoolYieldMinted)],
          ["To interest router", starUsd(revenue?.routerMinted)],
        ]}
      />
      <Panel title="XLM/USD price feed" rows={priceFeedRows} />
      <Panel
        title="Parameters"
        rows={[
          ["MCR / CCR", `${percent(risk?.minimum_collateral_ratio)} / ${percent(risk?.critical_collateral_ratio)}`],
          ["Minimum debt", starUsd(risk?.minimum_debt)],
          ["Debt cap", starUsd(risk?.debt_cap)],
          ["Changes", changes.length ? `${changes.length}, latest ${changes[0].eventKey}` : "None"],
        ]}
      />
    </section>
  );
}
