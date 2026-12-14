# Lucent indexer

SubQuery indexer for the Lucent (starUSD) Soroban contracts. It stores contract
events and periodic contract reads in Postgres and serves them over GraphQL:
troves by owner, ordering hints, Stability Pool deposits, liquidations,
redemptions and protocol history.

Hosted endpoints (GraphQL `POST`):

- Testnet: <https://aws1.r13n.dev/lucent-subgraph>
- Mainnet: <https://aws1.r13n.dev/lucent-subgraph-mainnet>

## Units

Values are raw base-unit integers and are never converted here. Amounts use
**1e7**; rates, ratios, fees and prices use **1e14**.

## Run locally

```sh
# From the repo root: start the local chain and deploy the contracts.
docker compose -f e2e/docker-compose.yml up -d
e2e/scripts/wait-for-rpc.sh
e2e/scripts/bootstrap-local.sh

# Build and run the indexer.
cd subgraph
npm ci
npm run config:local -- --docker
npm run verify:reads
npm run codegen && npm run build
npm run start:docker
```

GraphQL playground: <http://localhost:3000>. See `.env.example` for the RPC and
Horizon URLs used inside Docker.

## Testnet and mainnet

```sh
npm run config:testnet   # indexing starts at the current ledger
LUCENT_RPC_URL=https://mainnet.sorobanrpc.com npm run config:mainnet -- --start-ledger N
```

The sync verifies the network, the RPC retention window, every contract's
deployed Wasm hash (required on mainnet) and the storage layout, then writes
`src/config/generated/addresses.json`. The address book pins the storage
versions of the registry, TroveManager and SortedTroves, chosen by the
manifest's `source.contract_version_policy` (`src/config/storage-layouts.ts`;
no policy means `legacy`, as in `scripts/testnet/verify.sh`). The indexer
refuses any other version, so a storage migration stops discovery instead of
being misread. Regenerate the address book after an upgrade that migrates
storage.

Soroban RPC keeps about 7 days of events, so history before the start ledger is
not recoverable. Pick the start ledger from `getHealth.oldestLedger` plus a
margin. On startup the indexer reads current state from the contracts once it
is within a minute of the chain tip.

The fingerprint in the address book covers the start ledger and endpoints, not
the storage versions (a safety check that does not change what is indexed).
Changing any of them needs a clean database (`down -v`), and the frontend and
monitor pin the new fingerprint (`npm run config:<network>` in `frontend/`).

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run config:local` / `config:testnet` / `config:mainnet` | Generate `src/config/generated/addresses.json` from a deployment manifest |
| `npm run verify:reads` | Check the contract reads the indexer depends on |
| `npm run verify:graphql` | Run the owner and ordering queries against `LUCENT_GRAPHQL_URL` |
| `npm run codegen` | Generate entity classes from `schema.graphql` |
| `npm run build` | Bundle mappings to `dist/index.js` |
| `npm run test` | Unit tests |
| `npm run start:docker` / `stop:docker` | Run Postgres, the indexer and GraphQL |

## Layout

```
project.ts       one datasource per contract
schema.graphql   entities -> Postgres tables -> GraphQL
src/config/      address book generated from the deployment manifest
src/decode/      Soroban value decoding and event payload types
src/mappings/    event handlers
src/chain/       contract reads (needs --unsafe)
src/query/       owner and ordering queries
```

## Ledger fetch

The image replaces the node's per-ledger fetch (`docker/stellar-ledger-fetch.cjs`).
Stock `@subql/node-stellar` 6.2.0 pages through every Horizon transaction,
operation and effect of each ledger: on mainnet about 18 requests, 5 s and over
1.5 GB per ledger, too slow to keep up with the chain. The replacement fetches
the Horizon ledger header and the ledger's Soroban RPC events, which is all the
mappings read.

- The base image is pinned by digest, and the build checks every upstream file
  the replacement depends on (`docker/upstream.sha256`).
- Transactions and operations are rebuilt from events and carry no success flag
  or operation type. The node refuses to start a project with transaction,
  operation or effect handlers.
- It also delivers the native asset's fee events of failed transactions, which
  the stock fetch drops. Lucent does not watch the native asset.

Checks:

```sh
docker build -t lucent-subgraph .
# Offline, against the upstream modules in the image (CI runs this):
docker run --rm --entrypoint node -v "$PWD/docker/ledger-fetch-contract.cjs:/check.cjs:ro" lucent-subgraph /check.cjs
# Live, stock against replacement on real ledgers (--limit exercises paging):
docker run --rm --memory 3g --entrypoint node -v "$PWD/docker/compare-ledger-fetch.cjs:/compare.cjs:ro" lucent-subgraph \
  /compare.cjs --rpc https://mainnet.sorobanrpc.com --horizon https://horizon.stellar.org [--limit 100] LEDGER...
```

Re-run both after changing the base image digest, then update
`docker/upstream.sha256`.

## Deployment

Use `docker-compose.production.yml` with an `.env.production` beside it:

| Variable | Notes |
| --- | --- |
| `POSTGRES_PASSWORD`, `INDEXER_PASSWORD`, `QUERY_PASSWORD` | Separate random values; the role passwords apply only when the volume is first created |
| `LUCENT_RPC_URL`, `LUCENT_HORIZON_URL` | Runtime endpoints; keep provider URLs out of committed files |
| `LUCENT_GRAPHQL_PORT` | Loopback port for GraphQL (default 3000) |
| `SUBQUERY_BATCH_SIZE` | Ledgers fetched in parallel. Below 10 the node fetches one at a time: its ramp adds `floor(batch / 10)` every 5 blocks. Mainnet runs 20 |
| `SUBQUERY_MEM_LIMIT` | Container memory cap (default 1536m); mainnet peaks near 520 MiB at batch 20 |
| `LUCENT_RPC_EVENTS_LIMIT` | RPC page size for events (default 10000, the stellar-rpc maximum) |

```sh
docker compose -p <project> -f docker-compose.production.yml --env-file .env.production up -d --build
```

Notes:

- `--unsafe` is required for contract reads, so run it self-hosted.
- Use a dedicated Soroban RPC and Horizon provider; public endpoints rate-limit
  sustained indexing.
- Alert on indexer lag: falling more than 7 days behind loses events
  permanently. The frontend treats indexer state older than 5 minutes as stale.
- Testnet resets periodically; the indexer can be restarted from an empty
  database.

## Security and release limits

This indexer is validated for local, testnet and mainnet use. Dependency remediation
and separate reviews of the pinned node and query images remain production
release gates; do not force incompatible framework upgrades with `npm audit fix --force`.
Use trusted local manifests, not arbitrary IPFS projects.

Keep the database private and the GraphQL port on loopback behind authenticated,
TLS-protected, rate-limited ingress. Never expose node administration endpoints.
No private keys are needed. Back up the database and validate restores before
upgrades; monitor growth from retained observation revisions.
