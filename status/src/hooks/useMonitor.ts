import { useEffect, useState } from "react";

import { parseNetwork, type Network } from "@/lib/format.ts";
import type { MonitorEvent, MonitorStatus } from "@/lib/types.ts";
import { parseEvents, parseStatus } from "@/lib/validate.ts";

export const POLL_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 12_000;

export type MonitorState = {
  /** True until the first status request settles. */
  loading: boolean;
  /** Last successfully validated status (kept while later requests fail). */
  status: MonitorStatus | null;
  /** When `status` was fetched, as epoch ms. */
  statusFetchedAt: number | null;
  /** True when the most recent status request failed or was malformed. */
  statusError: boolean;
  events: MonitorEvent[] | null;
  eventsError: boolean;
  network: Network | null;
};

// A plain GET with no custom headers, so the first call reuses the
// `<link rel="preload" as="fetch">` responses started by index.html.
async function getJson(path: string): Promise<{ body: unknown; response: Response }> {
  const response = await fetch(path, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return { body: (await response.json()) as unknown, response };
}

/**
 * Polls /api/status and /api/events every 30 s; each response updates the page
 * as soon as it arrives. Polling pauses while the tab
 * is hidden and refreshes immediately when it becomes visible again.
 */
export function useMonitor(): MonitorState {
  const [state, setState] = useState<MonitorState>({
    loading: true,
    status: null,
    statusFetchedAt: null,
    statusError: false,
    events: null,
    eventsError: false,
    network: null,
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    // Per-effect (not a ref) so a StrictMode remount does not inherit a
    // cancelled run's in-flight flag and skip its first load.
    let inflight = false;

    // Status and events land independently: the page renders as soon as
    // status arrives instead of waiting for the slower of the two.
    const load = async () => {
      if (inflight) return;
      inflight = true;
      const status = getJson("/api/status")
        .then(({ body, response }) => ({
          status: parseStatus(body),
          network: parseNetwork(response.headers.get("x-lucent-network")),
        }))
        .then(
          (value) => {
            if (cancelled) return;
            setState((prev) => ({
              ...prev,
              loading: false,
              status: value.status,
              statusFetchedAt: Date.now(),
              statusError: false,
              network: value.network,
            }));
          },
          () => {
            if (cancelled) return;
            setState((prev) => ({ ...prev, loading: false, statusError: true }));
          },
        );
      const events = getJson("/api/events")
        .then(({ body }) => parseEvents(body))
        .then(
          (value) => {
            if (!cancelled) setState((prev) => ({ ...prev, events: value, eventsError: false }));
          },
          () => {
            if (!cancelled) setState((prev) => ({ ...prev, eventsError: true }));
          },
        );
      await Promise.all([status, events]);
      inflight = false;
    };

    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      timer = setTimeout(async () => {
        await load();
        if (!cancelled) schedule();
      }, POLL_INTERVAL_MS);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(timer);
        void load().then(() => {
          if (!cancelled) schedule();
        });
      } else {
        clearTimeout(timer);
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    void load().then(() => {
      if (!cancelled) schedule();
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return state;
}
