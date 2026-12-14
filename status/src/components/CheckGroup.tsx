import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.tsx";
import { StatusBadge } from "@/components/StatusBadge.tsx";
import { Time } from "@/components/Time.tsx";
import { formatDetails } from "@/lib/details.ts";
import { checkLabel } from "@/lib/labels.ts";
import type { Network } from "@/lib/format.ts";
import type { Check } from "@/lib/types.ts";

function CheckRow({ check, network }: { check: Check; network: Network | null }) {
  const { primary, rest } = formatDetails(check, network);
  return (
    <li className="lucent-check-row grid gap-1.5 py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium break-words">{checkLabel(check.key)}</p>
          <p className="text-muted-foreground break-words">{check.summary}</p>
        </div>
        <StatusBadge status={check.status} check={check} />
      </div>
      {primary.length > 0 ? (
        <dl className="flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
          {primary.map((row) => (
            <div key={row.label} className="flex gap-1.5">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="break-all" title={row.title}>
                {row.href ? (
                  <a className="underline underline-offset-2" href={row.href} target="_blank" rel="noopener noreferrer">
                    {row.value}
                  </a>
                ) : (
                  row.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="flex flex-wrap items-start gap-x-4 text-muted-foreground">
        <span>
          Observed <Time iso={check.observedAt} />
        </span>
        {rest.length > 0 ? (
          <details className="min-w-0 basis-full">
            <summary className="w-fit cursor-pointer select-none">Details</summary>
            <dl className="mt-1 grid gap-0.5 tabular-nums">
              {rest.map((row, index) => (
                <div key={`${row.label}-${index}`} className="flex flex-wrap gap-x-1.5">
                  <dt>{row.label}:</dt>
                  <dd className="break-all text-foreground">{row.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : null}
      </div>
    </li>
  );
}

export function CheckGroup({
  title,
  description,
  checks,
  network,
}: {
  title: string;
  description: string;
  checks: Check[];
  network: Network | null;
}) {
  return (
    <Card className="lucent-vault-card">
      <CardHeader>
        <CardTitle>
          <h2>{title}</h2>
        </CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        <ul>
          {checks.map((check) => (
            <CheckRow key={check.key} check={check} network={network} />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
