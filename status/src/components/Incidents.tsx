import { RefreshCw } from "lucide-react";

import { Badge } from "@/components/ui/badge.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card.tsx";
import { StatusBadge } from "@/components/StatusBadge.tsx";
import { Time } from "@/components/Time.tsx";
import type { IncidentRow } from "@/lib/incidents.ts";
import { checkLabel } from "@/lib/labels.ts";
import { utcTime } from "@/lib/time.ts";

export function Incidents({ incidents }: { incidents: IncidentRow[] }) {
  if (incidents.length === 0) return null;
  return (
    <Card className="lucent-vault-card">
      <CardHeader>
        <CardTitle>
          <h2>Active incidents</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ul>
          {incidents.map((incident) => (
            <li key={incident.key} className="lucent-check-row grid gap-1 py-3 first:pt-0 last:pb-0">
              <div className="flex items-start justify-between gap-3">
                <p className="font-medium break-words">{checkLabel(incident.key)}</p>
                {incident.recovering ? (
                  <Badge variant="outline" className="lucent-status" data-status="unknown">
                    <RefreshCw aria-hidden="true" />
                    Recovering
                  </Badge>
                ) : (
                  <StatusBadge status={incident.status} />
                )}
              </div>
              {incident.summary ? (
                <p className="text-muted-foreground break-words">{incident.summary}</p>
              ) : null}
              {incident.recovering ? (
                <p className="text-muted-foreground">
                  Checks are passing again; the monitor closes this after a sustained recovery.
                </p>
              ) : null}
              <p className="text-muted-foreground">
                Open since <Time iso={incident.openedAt} /> ({utcTime(incident.openedAt)})
              </p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
