import { CircleCheck, CircleHelp, CircleX, TriangleAlert } from "lucide-react";

import { Time } from "@/components/Time.tsx";
import { utcTime } from "@/lib/time.ts";
import type { Overall } from "@/lib/overall.ts";
import type { MonitorStatus } from "@/lib/types.ts";

const ICONS = {
  unavailable: CircleHelp,
  stale: CircleHelp,
  empty: CircleHelp,
  critical: CircleX,
  degraded: TriangleAlert,
  partial: CircleCheck,
  operational: CircleCheck,
} as const;

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function Note({ count }: { count: number }) {
  return count > 0 ? <> {plural(count, "area")} {count === 1 ? "is" : "are"} not monitored yet.</> : null;
}

function Description({
  overall,
  status,
  statusFetchedAt,
}: {
  overall: Overall;
  status: MonitorStatus | null;
  statusFetchedAt: number | null;
}) {
  const { counts } = overall;
  switch (overall.kind) {
    case "unavailable":
      return status && statusFetchedAt ? (
        <>
          The status service could not be reached. Showing the last known data, collected{" "}
          <Time iso={status.generatedAt} />. Retrying every 30 seconds.
        </>
      ) : (
        <>The status service could not be reached or returned an invalid response. Retrying every 30 seconds.</>
      );
    case "stale":
      return status?.lastCycleAt ? (
        <>
          The monitor has not completed a collection cycle recently. Last cycle{" "}
          <Time iso={status.lastCycleAt} /> ({utcTime(status.lastCycleAt)}). Checks below may be out of date.
        </>
      ) : (
        <>The monitor has not completed a collection cycle recently. Checks below may be out of date.</>
      );
    case "critical":
      return (
        <>
          {plural(counts.critical, "check")} reporting a critical problem.
          <Note count={counts.notMonitored} />
        </>
      );
    case "degraded":
      return (
        <>
          {plural(counts.warning, "check")} reporting a warning.
          <Note count={counts.notMonitored} />
        </>
      );
    case "partial":
      return (
        <>
          Everything that is monitored is healthy; {plural(counts.unknown, "check")} could not be verified.
          <Note count={counts.notMonitored} />
        </>
      );
    case "empty":
      return <>The monitor reported no checks.</>;
    default:
      return (
        <>
          All monitored checks are passing.
          <Note count={counts.notMonitored} />
        </>
      );
  }
}

export function Banner({
  overall,
  status,
  statusFetchedAt,
}: {
  overall: Overall;
  status: MonitorStatus | null;
  statusFetchedAt: number | null;
}) {
  const Icon = ICONS[overall.kind];
  return (
    <section
      className="lucent-risk"
      data-risk={overall.risk}
      role="status"
      aria-live="polite"
      aria-label="Overall status"
    >
      <div className="flex items-start gap-3">
        <Icon className="lucent-banner-icon mt-0.5 size-5 shrink-0" data-risk={overall.risk} aria-hidden="true" />
        <div className="grid gap-0.5">
          <p className="text-md font-semibold tracking-tight">{overall.title}</p>
          <p className="text-sm text-muted-foreground">
            <Description overall={overall} status={status} statusFetchedAt={statusFetchedAt} />
          </p>
        </div>
      </div>
    </section>
  );
}
