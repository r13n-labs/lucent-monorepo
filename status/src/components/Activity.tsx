import { Badge } from "@/components/ui/badge.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.tsx";
import { Time } from "@/components/Time.tsx";
import { explorerTxUrl, formatInteger, shortHash, truncate, isTxHash, type Network } from "@/lib/format.ts";
import type { MonitorEvent } from "@/lib/types.ts";

const MAX_EVENTS = 20;
const MAX_PAYLOAD_CHARS = 600;

const CATEGORY_LABEL: Record<string, string> = {
  transactions: "Transaction",
  admin: "Admin",
  redemptions: "Redemption",
  liquidations: "Liquidation",
};

function categoryLabel(category: string): string {
  return Object.hasOwn(CATEGORY_LABEL, category) ? (CATEGORY_LABEL[category] as string) : category || "Event";
}

function EventRow({ event, network }: { event: MonitorEvent; network: Network | null }) {
  const { details } = event;
  const hash = isTxHash(details.transactionHash) ? details.transactionHash : null;
  const url = explorerTxUrl(network, hash);
  const ledger = formatInteger(details.ledger);
  // Indexer payloads are untrusted: rendered as plain, truncated text only.
  const payload = typeof details.payload === "string" ? truncate(details.payload, MAX_PAYLOAD_CHARS) : null;
  const other = Object.entries(details).filter(
    ([key]) => !["payload", "transactionHash", "ledger"].includes(key),
  );

  return (
    <li className="lucent-check-row grid gap-1.5 py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 font-medium break-words">{event.summary}</p>
        <Badge variant={event.severity === "info" ? "outline" : "secondary"}>
          {categoryLabel(event.category)}
        </Badge>
      </div>
      <p className="flex flex-wrap gap-x-4 text-muted-foreground tabular-nums">
        <Time iso={event.observedAt} />
        {ledger ? <span>Ledger {ledger}</span> : null}
        {hash ? (
          url ? (
            <a
              className="underline underline-offset-3 hover:text-foreground"
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              title={hash}
            >
              Tx {shortHash(hash)}
            </a>
          ) : (
            <span title={hash}>Tx {shortHash(hash)}</span>
          )
        ) : null}
      </p>
      {payload !== null || other.length > 0 ? (
        <details className="text-muted-foreground">
          <summary className="w-fit cursor-pointer select-none">Details</summary>
          <div className="mt-1 grid gap-0.5">
            {other.map(([key, value]) => (
              <p key={key} className="break-all">
                {key}: <span className="text-foreground">{value === null ? "null" : String(value)}</span>
              </p>
            ))}
            {payload !== null ? (
              <pre className="font-mono break-all whitespace-pre-wrap text-foreground">{payload}</pre>
            ) : null}
          </div>
        </details>
      ) : null}
    </li>
  );
}

export function Activity({
  events,
  error,
  network,
}: {
  events: MonitorEvent[] | null;
  error: boolean;
  network: Network | null;
}) {
  return (
    <Card className="lucent-vault-card">
      <CardHeader>
        <CardTitle>
          <h2>Recent activity</h2>
        </CardTitle>
        <CardDescription>Latest protocol events seen by the monitor</CardDescription>
      </CardHeader>
      <CardContent>
        {events === null ? (
          <p className="text-muted-foreground">
            {error ? "Recent activity is unavailable right now." : "Loading…"}
          </p>
        ) : events.length === 0 ? (
          <p className="text-muted-foreground">No recent protocol events</p>
        ) : (
          <>
            {error ? (
              <p className="mb-3 text-muted-foreground">
                Could not refresh activity; showing the last loaded events.
              </p>
            ) : null}
            <ul>
              {events.slice(0, MAX_EVENTS).map((event) => (
                <EventRow key={event.id} event={event} network={network} />
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
