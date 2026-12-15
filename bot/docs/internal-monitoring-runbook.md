# Internal monitoring

Lucent's operations monitor is a separate read-only process in `bot/`. It collects
evidence, evaluates thresholds, persists incident and event history, and optionally
delivers Telegram notifications. It never signs or submits chain transactions or
calls liquidation, redemption, or TTL execution controls. It runs without Hermes
or any model provider.

## Configure and check

Run commands from `bot/` with Node.js 26 (Active LTS) and the locked dependencies installed:

```sh
npm ci
cp config/monitoring.env.example .env.monitoring
chmod 600 .env.monitoring
```

The example selects the bundled testnet deployment. Set the actual bot API addresses,
watched public accounts, and indexer identity before interpreting all coverage as
healthy. It contains no signing keys. Keep `.env.monitoring` untracked.

`MONITOR_INDEXER_FINGERPRINT` is the `fingerprint` in the **deployed indexer's** generated
`subgraph/src/config/generated/addresses.json`, produced by `sync-deployment.ts`.
Obtain that deployment artifact and verify its network, contract addresses, and
history start against the intended deployment before pinning its 64-character digest.
This is distinct from the bot deployment-manifest fingerprint. Do not automatically
trust a fingerprint returned by an arbitrary GraphQL endpoint. An absent pin leaves
indexer identity unknown; a mismatch prevents trusted activity ingestion.

The bundled example leaves `MONITOR_WATCHED_ACCOUNTS` blank. Populate it with the public
accounts whose confirmed transactions you need to track, including the bot fee payers.
No configured accounts means unavailable failed-transaction coverage, not zero failures.

For mainnet, select `LUCENT_ENV=mainnet`, `LUCENT_DEPLOYMENT_FILE=../deployments/mainnet-xlm.json`,
the public-network passphrase, `https://mainnet.sorobanrpc.com`, and
`https://horizon.stellar.org`. Verify the manifest's executable hashes and current registry
roles on-chain before choosing the public simulation account and watched accounts. The
manifest's original deployer may no longer be the protocol admin. Do not reuse the testnet
indexer URL or fingerprint for mainnet. Leave `MONITOR_BOTS_JSON='[]'` until the execution
bots are deployed: coverage remains visibly unconfigured, without paging for nonexistent bots.

The monitoring npm commands load `.env.monitoring` when it exists; explicitly exported
environment variables take precedence. They do not load the execution services' `.env`.
Use `npm run monitoring:check` for a fresh collection without database writes or
notifications. Use `npm run monitoring:status` to read a saved database without
collecting or delivering anything. The default database is
`./data/internal-monitoring.sqlite`; `MONITOR_DATA_PATH` selects another file.

Start the daemon with `npm run monitoring:dev`, or build and run the compiled service:

```sh
npm run build
npm run monitoring:start
```

The daemon owns an exclusive lock for its database. Run one writer per database and
keep separate state files for different deployments. The store is bound to deployment
identity; a changed manifest or network requires an intentional new database rather
than reusing old evidence. The scope also includes source endpoints, the indexer pin,
watched-account list, bot targets, and start ledger. Changing those settings requires
a separate `MONITOR_DATA_PATH`; preserve the previous database and its delivery records.

## Enable failed-transaction coverage for mainnet keepers

The optional [mainnet keeper overlay](../deploy/docker-compose.monitoring.mainnet-keepers.yml)
sets mainnet Horizon, the three public keeper accounts and a separate SQLite file on the
existing monitor volume. Verify each fee payer against the running service before use.
The overlay replaces the watch list. Preserve any additional watched accounts and choose
a new database filename if the scope changes. Keep the old file, WAL and outbox intact.

From `bot/`, keep the production Compose project name, deployment mount and monitor
environment file. Use the same Compose files on subsequent deployments. If the running
monitor also uses host-local overrides, such as one that joins the keepers' Docker networks,
pass them too, before the overlay. Without them the monitor cannot reach the keepers and
reports all of them as failed. List the files the running container was started with:

```sh
docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' \
  <operations-monitor container>
```

Check that the new filename is unused on first rollout. With an empty `MONITOR_EVENT_START_LEDGER`,
coverage starts at the first successful poll. For retained history, choose a start ledger
before initializing the new file and review the resulting notification backlog.

```sh
docker compose -f deploy/docker-compose.monitoring.yml \
  -f deploy/docker-compose.monitoring.mainnet-keepers.yml config --quiet
docker compose -f deploy/docker-compose.monitoring.yml \
  -f deploy/docker-compose.monitoring.mainnet-keepers.yml run --rm --no-deps \
  --entrypoint node operations-monitor dist/entrypoints/monitoring-main.js --check
```

The check uses the current monitor image and sends no notifications. It exits
with code 2 if any check is unhealthy, including a low Stability Pool balance. Review the
`transactions` and three `horizon:` checks, the other source checks and the delivery
settings before recreating only `operations-monitor` with the overlay. After two polls,
confirm all three accounts have progressed from baseline to scanned and the public
status shows coverage. A separate historical replay on an isolated database can
verify failure detection without deliberately sending a failing transaction.

## Evidence and thresholds

| Category | Source and meaning |
| --- | --- |
| RPC health | RPC health, network identity, latest closed ledger, age, and lag between configured endpoints. Defaults: at most 60 seconds old and 5 ledgers behind the freshest verified endpoint. |
| Indexer lag | Pinned SubQuery identity and completed indexed ledger compared with a fresh RPC head. Default maximum lag: 20 ledgers. Source history and bootstrap/discovery state remain visible. |
| Oracle freshness | Direct unsigned simulation of the deployed feed. Mainnet also reads each SEP-40 provider's observation, metadata and individual on-chain age limit; warnings default to 80% of that limit (`MONITOR_ORACLE_SOURCE_WARNING_BPS=8000`). Degraded or divergent pricing modes are reported. Legacy/testnet feeds retain the 120-second absolute warning; contract expiry remains authoritative. |
| Bot liveness | Each configured service's live/ready endpoints and progress timestamps. Example maximum ages: liquidation 10 minutes, redemption 5 minutes, TTL 2 hours. A responding but stale process is unhealthy. |
| Failed transactions | Horizon confirmed unsuccessful transactions for configured public accounts, with network identity checked and durable account cursors. Simulation and policy rejections are not reported as on-chain failures. |
| Admin actions | Indexed protocol events from configured contract emitters: admin transfer, risk/configuration changes, minting pause, upgrades, roles, and branch lifecycle actions. |
| Redemptions | Indexed branch and registry redemption events with stable event IDs and transaction hashes. Both levels can describe the same operation; do not add them as separate volume. |
| Liquidations | Indexed liquidation batch events with transaction/ledger identity and available batch fields. |
| Risk thresholds | Direct simulated branch risk parameters, total collateral ratio, debt/cap, Stability Pool deposits, shutdown, and minting state. Debt-cap warning defaults to 90% utilization; minimum SP coverage defaults to 10% of branch debt. Ratios use exact integers. |

Tune the `MONITOR_*` settings in the [example configuration](../config/monitoring.env.example)
for the intended deployment. Token amounts use `1e7`; prices, rates and collateral
ratios use `1e14`; settings ending in `BPS` use `10_000 = 100%`.

Missing, malformed, stale, or identity-mismatched evidence stays unknown or unhealthy.
One source failure does not prevent the remaining sources from being collected.
Warnings default to a 30-second dwell; critical conditions alert immediately. Recovery
requires distinct fresh evidence across the configured recovery dwell, 60 seconds by
default. Unknown evidence cannot clear an incident. Persistent incidents have a default
one-hour reminder interval.

## Activity history

On the first run, an empty `MONITOR_EVENT_START_LEDGER` establishes the current completed
indexed ledger as the start of monitored protocol history. To request retained backfill,
set an explicit start ledger **before** initializing the database. This setting does
not rewind an existing cursor. The indexer may itself have only partial history.

Event pages use a fixed completed-ledger upper bound, stable event identities, and
durable cursors. Events and their notification outbox entries are committed with cursor
progress. An exhausted page budget is visible as incomplete coverage and resumes on a
later cycle. Errors, lost history, and changed source identity do not silently advance
the cursor or establish that no activity happened. Inspect the coverage checks after
an indexer migration or Stellar testnet reset.

With no explicit start ledger, each watched Horizon account establishes its own current
transaction baseline on first observation; earlier transactions are excluded. An explicit
`MONITOR_EVENT_START_LEDGER` also requests Horizon backfill: retained account transactions
are scanned in order and failures before that ledger are excluded. A requested start
outside retained history reports a gap. Adding or removing watched accounts changes the
monitoring scope and requires a new database, where every account establishes a new
baseline or backfill cursor.

## Read the API

The default address is `127.0.0.1:3003`:

```sh
curl http://127.0.0.1:3003/health/live
curl http://127.0.0.1:3003/health/ready
curl http://127.0.0.1:3003/v1/monitoring/status
curl http://127.0.0.1:3003/v1/monitoring/events
curl http://127.0.0.1:3003/v1/monitoring/outbox
curl http://127.0.0.1:3003/metrics
```

The outbox endpoint returns `{outbox,total,limit,offset,hasMore}` in oldest-first order.
It defaults to all delivery states, 100 records, and offset zero. Filter by
`state=pending|sending|sent|uncertain`, set `limit` from 1 to 200, and advance `offset`
while `hasMore` is true. Sent records include receipts; older unresolved records remain
accessible regardless of backlog size:

```sh
curl 'http://127.0.0.1:3003/v1/monitoring/outbox?state=uncertain&limit=100&offset=0'
curl 'http://127.0.0.1:3003/v1/monitoring/outbox?state=sent&limit=100&offset=100'
```

These endpoints are read-only. Liveness proves the monitoring process responds;
readiness reflects monitoring freshness and coverage. Use an independent supervisor or
uptime check for monitor outages: a stopped monitor cannot report its own failure.
The API includes private operational information and has no public authentication
layer; keep it on loopback or behind private authenticated ingress.

The bundled [`lucent-operations` skill](../skills/lucent-operations/SKILL.md) lets Hermes
or Codex explain this evidence. Make it available through your agent's skill directory
and point the agent at the Lucent checkout. The skill permits status/check reads and
does not grant execution or notification authority.

## Telegram delivery

Collection works with Telegram disabled. Pending notifications remain in the outbox;
review that backlog before enabling delivery. To enable the daemon's sender, configure
`MONITOR_TELEGRAM_TOKEN` and numeric `MONITOR_TELEGRAM_CHAT_ID` together. Set
`MONITOR_TELEGRAM_TOPIC_ID` when the destination is a forum topic. Keep these runtime
values out of source control and give the monitor only its intended destination.

The outbox records each notification before delivery, then marks it `sending`, `sent`,
or `uncertain`. Explicit rejection can be retried with backoff. A timeout, ambiguous
response, or interrupted send remains uncertain because the remote service may already
have accepted it. Other collection and delivery work continues. A validated receipt
identifies the expected chat/topic and message.

For an uncertain delivery, inspect the destination and outbox record. Stop the monitor
before resolving it, so the CLI can obtain the database lock:

```sh
# Use the exact notification ID returned by the outbox API.
npm run monitoring:resolve -- --id NOTIFICATION_ID --outcome sent
# Or, after checking the destination, explicitly permit another delivery attempt:
npm run monitoring:resolve -- --id NOTIFICATION_ID --outcome retry
```

`sent` records the operator's delivery decision; `retry` returns the item to pending.
Retrying a message that was actually accepted can create a duplicate. Restart the
daemon after reconciliation. Do not edit SQLite delivery rows or remove cursors to
force a retry.

## Container operation

The dedicated [Dockerfile](../Dockerfile.monitoring) builds the same bot package and
runs only the monitoring entrypoint as an unprivileged user. The
[Compose service](../deploy/docker-compose.monitoring.yml) persists `/data`, mounts the
deployment manifest read-only, and publishes the API on the host's loopback address.

```sh
export LUCENT_MONITOR_DEPLOYMENT_FILE_HOST="$(pwd)/config/testnet-xlm.json"
docker compose -f deploy/docker-compose.monitoring.yml up --build -d
```

Compose reads `bot/.env.monitoring` by default; override `LUCENT_MONITOR_ENV_FILE` for
another file. Bot URLs inside a container must name reachable services. `127.0.0.1`
refers to the monitor container itself; use service DNS on a shared private network or
`host.docker.internal` for a reachable host service. A host service listening only on
loopback may need a private proxy. If RPC headers are configured, add a read-only mount
for their mode-600 file and set its container path. The public testnet example needs no
header file.

Stop the service cleanly before copying its database and keep any SQLite WAL files
with an uncheckpointed backup. Retain the deployment config and source identity with
the backup. On restore, run `monitoring:status` first, then inspect coverage after the
first collection. Preserve uncertain sends for operator reconciliation.

## Source attribution

The design adapts the deterministic collectors, incident/recovery tracking, durable
notification outbox, and read-only Hermes pattern from
[`SentinelCodesBots/sentinel-hermes-agent` at `054014639751e7b98045ad23753d8feb3bc37455`](https://github.com/SentinelCodesBots/sentinel-hermes-agent/tree/054014639751e7b98045ad23753d8feb3bc37455).
This is an original Lucent implementation using its Soroban interfaces. No Sentinel
implementation code was copied; no license file was present in that reference checkout.
