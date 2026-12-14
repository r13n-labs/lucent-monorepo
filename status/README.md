# Lucent status page

Public status page for the Lucent protocol, served at `status.starusd.xyz`.
It is a Cloudflare Worker with static assets: a Vite + React + Tailwind page and
a tiny Worker script that proxies the read-only operations monitor.

## Data source

The page shows Stellar **mainnet** only. The monitor (`bot/src/monitoring`, see
`bot/docs/internal-monitoring-runbook.md`) is the mainnet deployment and
exposes a public read-only JSON API. The Worker handles only two routes and
fetches two fixed upstream paths (nothing from the client is forwarded):

| Page route | Upstream |
| --- | --- |
| `GET /api/status` | `$MONITOR_API_URL/v1/monitoring/status` |
| `GET /api/events` | `$MONITOR_API_URL/v1/monitoring/events` |

The Worker serves stale-while-revalidate from the data centre's Cache API, so
the edge-to-monitor round trip (seconds from a cold data centre) stays off the
visitor's path:

- copy younger than 15 s: served as is (`x-lucent-cache: hit`);
- copy 15–60 s old: served immediately while one background fetch refreshes it
  (`stale`);
- no copy, or older than 60 s: waits for the monitor (`miss`), so a dead
  monitor still shows as unavailable within a minute.

Concurrent requests in an isolate share one upstream fetch. Browsers may cache
for 15 s (`cache-control: public, max-age=15`); upstream failure, timeout (8 s)
or non-JSON becomes `502` with `cache-control: no-store` and is never cached.
Other methods get `405`.

`index.html` preloads both endpoints so they download alongside the JS bundle,
and the page renders as soon as `/api/status` arrives without waiting for
events. It polls every 30 seconds, pauses while the tab is hidden and refreshes
when it becomes visible.

Worker vars (plain, non-secret; declared in `cloudflare.config.ts`):

- `MONITOR_API_URL`, default `https://aws1.r13n.dev/lucent-monitor`.
- `STELLAR_NETWORK`, `mainnet` in production (the code also accepts `testnet`
  for local use). The monitor API does not report its network, so this selects
  the explorer links and the header label (sent to the page as the
  `x-lucent-network` response header).

The overall banner is derived on the client (API unreachable, stale, critical,
warning, unverifiable, all ok). Checks that are `unknown` because coverage is not
configured (`evidence: "unconfigured"` or `notify: false`) are shown as "Not
monitored" and never lower the banner; the all-ok title then reads "All
monitored systems operational". It deliberately does not mirror the API's
`status: "not-ready"`, which is also returned for merely unconfigured coverage.

## Local development

```sh
npm ci
npm run dev        # http://localhost:5173, proxies the live monitor API
npm run build && npm run preview  # runs the built Worker locally (http://localhost:4173)
```

## Checks

```sh
npm run typecheck
npm run lint
npm run test
npm run build
```

## Deploy

To deploy manually with the Cloudflare CLI, run the following from `status/`.

```sh
npm run deploy     # npm run build && cf deploy --prebuilt --mode production
```

The first deploy created the `starusd-status` Worker and attached the
`status.starusd.xyz` custom domain (the `starusd.xyz` zone must be on the same
Cloudflare account).

## Copied from `frontend/`

Keep these in sync when the frontend design changes:

- `src/index.css`: design tokens (minus `tw-animate-css` / `shadcn/tailwind.css`).
- `src/styles/lucent-brand.css`: subset of the brand layer; the `.lucent-status*`,
  `.lucent-check-row` and `.lucent-banner-icon` rules at the bottom are new here
  and use the frontend's existing risk tokens.
- `src/components/ui/{card,badge,skeleton}.tsx`, `src/lib/utils.ts`.
- `public/{favicon.svg,lucent-mark.png,lucent-mark.svg,_headers}`, `.oxlintrc.json`,
  `tsconfig*.json`.

Like the frontend, the page is dark-only (`<html class="dark">`).
