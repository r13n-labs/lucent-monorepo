import { Activity } from "@/components/Activity.tsx";
import { Banner } from "@/components/Banner.tsx";
import { CheckGroup } from "@/components/CheckGroup.tsx";
import { incidentRows } from "@/lib/incidents.ts";
import { Incidents } from "@/components/Incidents.tsx";
import { PageSkeleton } from "@/components/Skeletons.tsx";
import { Time } from "@/components/Time.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { NowProvider } from "@/components/NowProvider.tsx";
import { useMonitor } from "@/hooks/useMonitor.ts";
import { GROUPS, groupOf } from "@/lib/labels.ts";
import { deriveOverall } from "@/lib/overall.ts";
import type { Check } from "@/lib/types.ts";

function Page() {
  const monitor = useMonitor();
  const { status, statusError, loading } = monitor;
  const overall = deriveOverall({ apiError: statusError, status });
  // Last good data stays visible but greyed when the API cannot be reached.
  const dimmed = statusError && status !== null;

  const byGroup = new Map<string, Check[]>();
  for (const check of status?.checks ?? []) {
    const id = groupOf(check);
    byGroup.set(id, [...(byGroup.get(id) ?? []), check]);
  }

  return (
    <div className="lucent-app">
      <a className="lucent-skip-link" href="#main-content">
        Skip to content
      </a>
      <div className="lucent-shell flex flex-col">
        <header className="lucent-header">
          <div className="lucent-header-inner">
            <div className="lucent-header-primary flex flex-wrap items-center gap-6">
              <a className="lucent-brand" href="/" aria-label="Lucent status">
                <img
                  className="lucent-brand-mark"
                  src="/lucent-mark.png"
                  alt=""
                  width={24}
                  height={24}
                  decoding="async"
                />
                Lucent
              </a>
            </div>
            <div className="lucent-header-account flex flex-wrap items-center gap-3">
              {monitor.network ? (
                <span className="lucent-network" data-local="false">
                  {monitor.network === "mainnet" ? "Stellar mainnet" : "Stellar testnet"}
                </span>
              ) : null}
              {status ? (
                <Badge variant="outline" className={dimmed ? "opacity-60" : undefined}>
                  Updated <Time iso={status.generatedAt} />
                </Badge>
              ) : null}
            </div>
          </div>
        </header>
        <main id="main-content" className="lucent-main">
          <header className="lucent-page-heading">
            <h1>Status</h1>
            <p>Live operational status of the Lucent protocol and the services around it.</p>
          </header>

          {loading ? (
            <PageSkeleton />
          ) : (
            <>
              <Banner overall={overall} status={status} statusFetchedAt={monitor.statusFetchedAt} />
              <div className={dimmed ? "grid gap-6 opacity-50 grayscale" : "grid gap-6"}>
                {status ? <Incidents incidents={incidentRows(status)} /> : null}
                {GROUPS.map((group) => {
                  const checks = byGroup.get(group.id);
                  return checks && checks.length > 0 ? (
                    <CheckGroup key={group.id} title={group.title} description={group.description} checks={checks} network={monitor.network} />
                  ) : null;
                })}
              </div>
              <Activity events={monitor.events} error={monitor.eventsError} network={monitor.network} />
            </>
          )}
        </main>
        <footer className="px-4 pb-8 text-muted-foreground md:px-8">
          <p className="max-w-[68ch]">
            Data is collected every 30 seconds by the read-only Lucent operations monitor. “Not
            monitored” means coverage for that area is not set up yet; “Unknown” means the monitor
            could not verify a check. Neither means something is broken.
          </p>
        </footer>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <NowProvider>
      <Page />
    </NowProvider>
  );
}
