# Lucent Bots

Soroban-native liquidation, redemption, and TTL services for Lucent. The liquidation bot discovers
Lucent troves, tracks their collateral ratios, and can submit permissionless liquidations. The
separate redemption process quotes and executes normal starUSD-for-collateral redemptions through
the `CollateralRegistry`.

The bots live in `bot/` within the [Lucent repository](../README.md), alongside the
Soroban contracts, frontend, and end-to-end tests. The bot remains a separate npm package
with its own `package.json` and lockfile. Run all commands below from `bot/`; relative
configuration, database, and deployment paths are resolved from that directory.

The [funded atomic redemption executor](docs/redemption-atomic-runbook.md) now holds
USDC and completes buy → redeem → sell in one Soroban transaction, without flash loans.
Use `npm run redemption:atomic:testnet` for this mode; its default is simulation only.

The current release supports the deployed Lucent XLM branch on Stellar testnet. Core monitoring and
execution are implemented and a real bot-driven testnet liquidation has been confirmed. Mainnet
execution remains disabled until the production release gates are completed and reviewed.

## Internal operations monitor

The separate read-only operations bot monitors RPC health, indexer lag, oracle freshness,
bot liveness and progress, confirmed failed transactions for watched accounts, admin actions,
redemptions, liquidations, and branch risk thresholds. It persists incidents, event cursors,
and a Telegram notification outbox in its own SQLite database. Missing or stale evidence is
reported explicitly. Hermes can explain its status through the bundled
[`lucent-operations` skill](skills/lucent-operations/SKILL.md).

See the [internal monitoring runbook](docs/internal-monitoring-runbook.md) for configuration,
read-only checks, service startup, notification handling, and container operation.

## Quick start: monitor Lucent testnet

Requirements:

- Node.js 26.x (Active LTS). Node 27 is not supported: `package.json` `engines` is `>=26 <27`, matching
  the locked `better-sqlite3`, which supports Node up to 26.x. The `Dockerfile` and CI pin the same line.
- Internet access to Stellar testnet RPC and Horizon.

From the root of your Lucent checkout, install the bot dependencies:

```sh
cd bot
npm ci
```

Then start the bot with one command:

```sh
npm run liquidation:monitor:testnet
```

This command uses the tracked, secret-free [`.env.testnet`](.env.testnet) preset and the reviewed
[`config/testnet-xlm.json`](config/testnet-xlm.json) deployment manifest. It binds the API to
`127.0.0.1:3000`, stores state under `data/`, and forcibly disables transaction execution even if
execution-related variables are present in the parent shell. No local contract deployment,
private key, or personal `.env` is required.

While the bot is running, inspect it from another terminal:

```sh
curl http://127.0.0.1:3000/health/ready
curl http://127.0.0.1:3000/v1/branches
curl http://127.0.0.1:3000/v1/branches/xlm/troves
curl http://127.0.0.1:3000/v1/branches/xlm/candidates
curl http://127.0.0.1:3000/v1/execution
```

A healthy monitor returns `{"status":"ready","reasons":[]}`. Stop it with `Ctrl+C`.

## What the bot does

- Walks Lucent `SortedTroves` and separately discovers a debt-bearing zombie trove.
- Polls durable Soroban event cursors and periodically performs full reconciliation.
- Reads the effective Lucent price-feed quote and current branch risk parameters.
- Calculates collateral ratios and tracks near-liquidation and liquidatable troves.
- Revalidates every selected trove immediately before execution.
- Simulates, fee-caps, signs, submits, and confirms batches of up to six liquidations.
- Persists signed attempts and transaction hashes in SQLite to prevent duplicate submissions.
- Recovers unresolved attempts safely after process restarts.
- Exposes health, readiness, Prometheus metrics, branch state, candidates, and trove views.
- Supports optional Telegram commands and alerts plus Loki log delivery.

See the [operations runbook](docs/runbook.md) for execution and recovery procedures.

## TTL keeper milestone

Soroban contract instances, Wasm, and persistent records have ledger TTLs. Liquidation and
redemption activity cannot guarantee that every Lucent entry is touched often enough, especially on
quiet branches, and off-chain reads do not commit TTL extensions. The repository therefore includes
a separate TTL process.

The long-running monitor inventories every configured Lucent contract instance, deduplicated Wasm
entry, and SAC instance; validates live executables against the deployment manifest; records
`liveUntilLedgerSeq` snapshots in a separate SQLite database; and exposes health, targets, a
renewal-candidate plan, attempt history, and Prometheus metrics. Start it against the bundled
testnet deployment with one command:

```sh
npm run ttl:monitor:testnet
```

It listens on `127.0.0.1:3002`:

```sh
curl http://127.0.0.1:3002/health/ready
curl http://127.0.0.1:3002/v1/ttl/status
curl http://127.0.0.1:3002/v1/ttl/targets
curl http://127.0.0.1:3002/v1/ttl/plan
curl http://127.0.0.1:3002/v1/ttl/attempts
curl http://127.0.0.1:3002/metrics
```

The monitor is always read-only. Use the separate one-shot commands to inspect the current plan or
perform an authoritative transaction simulation without signing or submitting anything:

```sh
npm run ttl:plan:testnet
npm run ttl:simulate:testnet
```

Phase 2 also implements guarded static renewal. It builds exactly one `ExtendFootprintTTLOp` with
an exact read-only footprint, re-audits eligibility, resolves the network TTL maximum, simulates,
fee-caps, inspects, durably records, signs, submits through one pinned RPC, recovers by hash and
sequence, and checks the resulting TTL. Submission requires all execution gates, a funded dedicated
testnet account, its matching secret supplied from an untracked environment file, and a stable
operator-chosen attempt ID. Stop the TTL monitor first because renewal and monitoring deliberately
share an exclusive database lock.

```sh
# .env.ttl.testnet.local is gitignored; set its mode to 600.
set -a
source .env.ttl.testnet.local
set +a
npm run ttl:execute:testnet -- --attempt-id ttl-testnet-20260910-01
```

The private file needs only `TTL_SIGNER_PUBLIC_KEY=<G...>` and `TTL_KEEPER_SECRET=<S...>`; never add
the secret to `.env.testnet`. The signer must retain at least 6 XLM under the current balance and fee
caps. Reuse the exact same attempt ID after any interrupted run. Mainnet execution is hard-disabled.

Phase 3 now implements exact persistent-key codecs, a digest-pinned reviewed-seed format, durable
and idempotent event replay, bounded SortedTroves/zombie reconciliation, storage-version checks,
depositor/reward-sum and surplus lifecycle rules, and guarded integration with the existing renewal
planner. Persistent targets enter a plan only after event coverage converges beyond the state-read
proof ledger. The current public testnet preset still reports `persistentCoverage: incomplete` and
`productionReady: false` because its manifest has no historical event origin and no reviewed seed;
static Phase 2 planning remains available. Lucent already makes the normal transaction fee payer
fund bump-on-use rent; the keeper is the backstop for shared and inactive state. The reusable
`StellarTtlUserRenewalBuilder` prepares simulated, fee-capped, unsigned wallet envelopes for a
wallet-owned trove or surplus claim. It also returns the exact semantic persistent footprint and
current minimum TTL; it has no keeper signer or submission method. Stability Pool wallet renewal
fails closed on the currently supported deployment because that deployed contract does not expose
`extend_depositor_ttl`; the central keeper's exact-footprint path still covers deposits.

For an older deployment, configure both `TTL_INVENTORY_SEED_FILE` and the exact lowercase
`TTL_INVENTORY_SEED_SHA256`. The reviewed JSON must be bound to the environment, network-passphrase
hash, deployment-manifest fingerprint, supported Lucent source commit, and every deployment branch.
It lists all registered batch managers, Stability Pool depositors with retained liabilities, and
positive surplus claimants as of a closed `seed_ledger`; event replay starts at the following
ledger. A missing file/digest pair, altered bytes, actor duplication, invalid address, binding
mismatch, cursor gap, stale proof, or unknown storage version keeps persistent renewal disabled.
The seed schema is enforced by [`inventory-seed.ts`](src/ttl/config/inventory-seed.ts).

Phase 4 adds disabled-by-default long-running renewal, persistent policy-bound pause/resume,
authenticated controls, Unix-socket external signing, read-RPC quorum and pinned-submit health,
rolling spend caps/accounting, stateful alerts, verified database backup/restore, and a hardened
dedicated container. Automation requires complete persistent inventory and starts paused. Resume
performs fresh inventory, RPC, signer, balance, recovery, and budget checks; the worker checks the
pause again immediately before every signature. The current public testnet preset intentionally
cannot be resumed until its reviewed inventory seed is supplied.

See the [keeper operations runbook](docs/runbook.md#redemption-and-ttl-operations) for
execution, signer, incident, and verified backup/restore procedures.

Archived-state recovery remains outside the renewal bot. A separate command can simulate a manual
`RestoreFootprintOp` only for explicit target IDs that a fresh complete audit classifies as
missing. It returns a review summary and transaction hash, but never an envelope, signature, or
submission method:

```sh
npm run ttl:restore:plan:testnet -- \
  --source-account G... \
  --target-id instance:...
```

The planner rejects live or unknown targets, incomplete persistent coverage, oversized or changed
footprints, and protocol-23 automatic restore lists. Executing restoration remains a
separate recovery workflow; this command only plans it.

Pinned local end-to-end assurance now renews static and persistent entries with an ephemeral signer,
replaces the keeper database from a verified backup, and checks restart readiness under testnet-
shaped limits. Run it using the [local assurance commands](#local-quickstart-assurance).

For a local Quickstart deployment, point `LUCENT_DEPLOYMENT_FILE` in an untracked `.env` at its
deployment manifest and run `npm run ttl:monitor:local`. This command also forces execution off.

## Repository layout

The liquidation, redemption, and TTL bots are separate processes in the `bot/` package.
Paths in this table are relative to `bot/`:

| Path | Responsibility |
| --- | --- |
| `src/entrypoints` | Process launchers and operator-command entrypoints only |
| `src/liquidation` | Liquidation configuration, domain, services, ports, adapters, and storage |
| `src/redemption` | Redemption configuration, domain, services, ports, adapters, and storage |
| `src/ttl` | TTL inventory, auditing, guarded renewal, recovery, observability, and storage |
| `src/shared/config` | Deployment manifest loading and protocol deployment types |
| `src/shared/domain` | Numeric, fee, and Lucent trove primitives used by both bots |
| `src/shared/observability` | Alerts and alert transports used by both bots |
| `src/shared/stellar` | RPC infrastructure, compatibility pins, and generated Lucent bindings |
| `src/shared/storage` | Cross-process safety primitives |

Entrypoints assemble dependencies and start processes; protocol and policy logic belongs in the
feature domain or service modules rather than in `src/entrypoints`.

## Verified testnet deployment

The bundled manifest is a minimal bot-specific copy of the current Reflector schema-12 deployment
record. It contains public contract addresses and reviewed Wasm hashes, not account secrets.
The preset uses separate `testnet-reflector-*` databases; retain older databases as history and
use fresh state when switching deployments.
Aquarius cycle execution needs a reviewed buy pool for this deployment's starUSD; the preset
leaves its pool ID and hash empty rather than carrying the retired deployment's pool.

| Item | Value |
| --- | --- |
| Network | Stellar testnet |
| Branch | XLM collateral / starUSD debt |
| Reflector testnet source commit | `5af12d1a45b538f63cda9df142c8234e327876f1` |
| Common binding generation source | `a326aa497d7578ca54ac639895daf32c1f23bf7d` |
| BranchManager | `CBOUBZEXQGA3ERTECQY3LSMZPOFT2NDVZ2HPNB7JWIKKSRUG3YO3Z3E6` |
| TroveManager | `CCBV7NVIRCWUY7I4RGNHG7N3PW7FQFVJUG3MT2RW2TMVPXBTQCQ5MT54` |
| Test oracle | `CCFNNQJLZLOSD34PFA262LUP2NJXUVHU7AEOXWDGWOUV5MD3SCQRBUZM` |
| starUSD SAC | `CCTSOUSN26X2KQ5CIYGEFDQNJ5ITJBTCRYGI75OPPSU7JGDZF3IV43XX` |

The bot completed a real liquidation on this deployment:

- Transaction: [`9139bcd688abdec08abb832ad2766697a0bde8d0b63685630cae740b2d75a673`](https://stellar.expert/explorer/testnet/tx/9139bcd688abdec08abb832ad2766697a0bde8d0b63685630cae740b2d75a673)
- Result: `SUCCESS` in ledger `4,537,962`.
- Outcome: one trove closed, debt offset through the Stability Pool, and 1 XLM paid as liquidator
  compensation.

## Redemption bot milestone

This repository now also contains a separate-process Lucent normal-redemption implementation. It
shares reviewed bindings and deployment metadata with the liquidation bot but uses independent
`REDEMPTION_*` configuration, a dedicated signer, and `lucent-redemption.sqlite` state.

Start the monitor-only redemption service without a secret or transaction:

```sh
npm run redemption:monitor:testnet
```

It listens separately on `127.0.0.1:3001` by default:

```sh
curl http://127.0.0.1:3001/health/ready
curl http://127.0.0.1:3001/v1/redemption/status
curl http://127.0.0.1:3001/v1/redemption/quote
curl 'http://127.0.0.1:3001/v1/redemption/quote?amount_base_units=10000000'
curl http://127.0.0.1:3001/metrics
```

For a single quote printed to the terminal, use `npm run redemption:quote:testnet`.
Quotes report `ledgerStart`, `ledgerEnd`, and `ledgerSpan`; reads spanning more than one ledger are
retried and then rejected. The one-shot executor always performs a separate authoritative
transaction simulation immediately before signing.

With a dedicated prefunded testnet secret supplied only in the process environment, run the full
preflight and authoritative simulation while keeping submission disabled:

```sh
REDEMPTION_REDEEMER_SECRET=<DEDICATED_TESTNET_SECRET> \
npm run redemption:simulate:testnet
```

The command writes only to a dedicated simulation database, not the live execution/recovery
database. Keep those paths separate when overriding configuration.

Submission additionally requires the explicit `redemption:execute:testnet` command, which turns on
the separate submission deadman switch. Mainnet remains hard-disabled. Signed envelopes are
persisted before the send boundary but omitted from command output. A process lock serializes
one-shot execution against the same recovery database. Submitted one-shots require a stable
operator-chosen ID; reuse the exact ID after a timeout or process restart:

```sh
REDEMPTION_REDEEMER_SECRET=<DEDICATED_TESTNET_SECRET> \
npm run redemption:execute:testnet -- --attempt-id testnet-redemption-001
```

For a production-oriented signer deployment, set `REDEMPTION_SIGNER_BACKEND=unix-socket`, pin the
dedicated `REDEMPTION_SIGNER_PUBLIC_KEY`, and provide an absolute
`REDEMPTION_SIGNER_SOCKET_PATH`. Leave `REDEMPTION_REDEEMER_SECRET` empty. The bot checks the
sidecar's key identity before each new signing step and in service readiness, sends the complete
signing intent, binds each reply to its exact request, and verifies every returned signature
locally. A signer outage does not prevent recovery of already-signed work. The provider-specific
KMS/HSM adapter and its testnet drill are still required; see the
[keeper operations runbook](docs/runbook.md#redemption-and-ttl-operations).

Phase 6C adds bounded read-RPC failover and quorum-based recovery, a deliberately single pinned
submit endpoint, dependency readiness/metrics/alerts, and verified database backup/restore. Before
every new signature, the healthy read count must satisfy `REDEMPTION_RESOLUTION_RPC_QUORUM`.
Submission never fails over blindly after a transport error because the original endpoint may have
accepted the signed transaction. See the
[keeper operations runbook](docs/runbook.md#redemption-and-ttl-operations).

Phase 4 adds an optional long-running automation worker. It is disabled by default, starts in a
persistently paused state, and requires a short-lived one-shot approval by default. Before signing,
it performs a fresh post-compatibility quote, authoritative simulation, exact transaction-fee
valuation, inventory/reserve checks, minimum-output and minimum-profit checks, and cooldown
enforcement. Rejected policy evaluations back off for `REDEMPTION_POLICY_RETRY_MS` instead of
repeating expensive simulations every poll. Only native XLM collateral can currently pass
automated valuation.

Configure a dedicated secret, an operator token of at least 32 characters, and explicit economic
policy in an untracked `.env.testnet.local`. Load that file into the process environment,
then start the still-paused worker. Never add secrets to the tracked `.env.testnet` preset:

```sh
npm run redemption:automate:testnet
```

Inspect it, resume it, and grant one expiring approval with the authenticated controls:

```sh
curl http://127.0.0.1:3001/v1/redemption/automation
curl http://127.0.0.1:3001/v1/redemption/attempts
curl -X POST -H "Authorization: Bearer $REDEMPTION_OPERATOR_TOKEN" \
  http://127.0.0.1:3001/v1/redemption/control/resume
curl -X POST -H "Authorization: Bearer $REDEMPTION_OPERATOR_TOKEN" \
  http://127.0.0.1:3001/v1/redemption/control/approve
```

Pause revokes any pending approval. An approval is consumed atomically immediately before signing,
not when quoting or simulating, and it is cryptographically scoped to the network, signer, call,
operator token, fee, and economic-policy configuration that was active when it was granted. Pausing
cannot cancel a transaction that is already signed; startup recovery intentionally resolves signed
or submitted attempts even while paused. The default 100% inventory-cost basis normally blocks
redemption after protocol and network fees, so operators must set a defensible cost basis rather
than treating collateral valued by the price feed as realized profit.

The first controlled redemption succeeded on testnet:

- Transaction: [`42729bd5309f81807a0f1b34854b2ef26bf63b696062a3d3f6466cb2b81bd83a`](https://stellar.expert/explorer/testnet/tx/42729bd5309f81807a0f1b34854b2ef26bf63b696062a3d3f6466cb2b81bd83a)
- Result: `SUCCESS` in ledger `4,549,512`.
- Outcome: 1.0000000 starUSD burned, 4.9425188 XLM sent to the redeemer, and 0.0574812 XLM charged
  as the Lucent redemption fee.

The prefunded worker uses starUSD already held by the bot; Lucent itself does not buy it from a DEX
during redemption. Phase 5 adds an opt-in Aquarius funding mode that executes three independently
recoverable transactions: an exact-input USDC-to-starUSD buy through the pinned direct pool, the
Lucent redemption, and a freshly quoted exact-input XLM-to-USDC sale. The global routing API is
quote-only: the bot decodes the route, verifies every pool hash/address mapping on-chain, checks
router and pool Wasm hashes, constructs a narrowly authorized transaction itself, and persists the
signed envelope before sending.

Before running cycle commands, export `REDEMPTION_AQUARIUS_BUY_POOL_ID` and
`REDEMPTION_AQUARIUS_BUY_POOL_HASH` for a reviewed test USDC pool paired with the starUSD issuer
in `config/testnet-xlm.json`. The testnet preset leaves both blank.

Run a submission-disabled full-cycle quote with the secret-free testnet preset:

```sh
REDEMPTION_VIEWER_PUBLIC_KEY=<CYCLE_ACCOUNT> \
REDEMPTION_AMOUNT_BASE_UNITS=4000000 \
REDEMPTION_MAX_TRANSACTION_FEE_STROOPS=2000000 \
npm run redemption:cycle:simulate:testnet
```

The account must already have a USDC trustline and enough USDC for the exact-input buy. A dedicated
testnet-only provisioning helper is dry-run by default:

```sh
npm run redemption:cycle:provision:testnet
REDEMPTION_PROVISION_APPLY=true npm run redemption:cycle:provision:testnet
```

Normal one-shot execution requires a dedicated secret in the process environment plus the separate
full-cycle gate:

```sh
REDEMPTION_REDEEMER_SECRET=<DEDICATED_TESTNET_SECRET> \
REDEMPTION_AMOUNT_BASE_UNITS=4000000 \
REDEMPTION_MAX_TRANSACTION_FEE_STROOPS=2000000 \
npm run redemption:cycle:execute:testnet -- --cycle-id testnet-cycle-001
```

Reuse the same cycle ID after any interrupted invocation. Once that durable ID is terminal, the
command returns its existing result rather than starting another economic cycle.

For the guarded long-running version, configure the operator token and economic policy, then use
`npm run redemption:cycle:automate:testnet`. It starts paused and uses the same authenticated
resume/approve controls as prefunded automation. One approval is consumed at the capital-committing
buy and permits policy-controlled completion of that cycle; pause checks run before initiating
redemption and sale. Already-signed transactions are always recovered.
After a confirmed buy, any failed or blocked later leg terminates in `ManualIntervention` rather
than silently starting another cycle. Cycle history is available from `/v1/redemption/cycles`.

Phase 6A adds a dry-run-first, local operator reconciliation command for `ManualIntervention`.
It verifies the persisted hash, source, sequence, ledger result, charged fee, and current balances.
Only conclusive zero-residual evidence releases the latch; acknowledgments do not. See the cycle
runbook for the inspected-close and externally-neutralized workflows.

The first bot-driven three-leg cycle succeeded on testnet on 2026-09-07:

- Buy transaction: [`d692c4c704b99e5528d2fc566f562c1c265a431cacbf2efb0a5363504c631f46`](https://stellar.expert/explorer/testnet/tx/d692c4c704b99e5528d2fc566f562c1c265a431cacbf2efb0a5363504c631f46)
- Redemption transaction: [`47b54661f07b676ffc528daf93b6da54fb982a34e31599120a6c9ee893c7969d`](https://stellar.expert/explorer/testnet/tx/47b54661f07b676ffc528daf93b6da54fb982a34e31599120a6c9ee893c7969d)
- Sale transaction: [`4ddffd3979df16f7f7687f84bcfde220296cc9b5254b81d99621ea9437c6bb93`](https://stellar.expert/explorer/testnet/tx/4ddffd3979df16f7f7687f84bcfde220296cc9b5254b81d99621ea9437c6bb93)

The cycle spent 0.4080000 USDC, bought 0.4075946 starUSD, redeemed 0.4000000 starUSD
for 1.9778067 XLM, and sold that collateral for 2.6249389 USDC. Testnet pool pricing is artificial;
this proves mechanics and recovery boundaries, not a mainnet arbitrage opportunity. See the
[cycle runbook](docs/redemption-cycle-runbook.md) for setup and execution boundaries.

The deployment uses a controllable test oracle and is shared test infrastructure. Do not change its
price, submit a liquidation, or interact with another user's trove without explicit approval.

## Running modes

| Goal | Command | Transaction execution |
| --- | --- | --- |
| Observe the existing public testnet deployment | `npm run liquidation:monitor:testnet` | Forced off |
| Audit static TTLs on the public testnet deployment | `npm run ttl:monitor:testnet` | Forced off |
| Print the current static TTL renewal plan | `npm run ttl:plan:testnet` | Forced off |
| Simulate eligible static TTL renewal | `npm run ttl:simulate:testnet` | Forced off |
| Soak an already-running testnet TTL monitor | `TTL_SOAK_EXPECT_READY=false npm run smoke:ttl:testnet` | Read-only API checks |
| Simulate an exact reviewed restoration plan | `npm run ttl:restore:plan:testnet -- --source-account <G...> --target-id <audit-id>` | Cannot sign or submit |
| Execute controlled static TTL renewal | `npm run ttl:execute:testnet -- --attempt-id <stable-id>` | Explicit testnet gates and dedicated secret required |
| Run paused TTL automation on testnet | `npm run ttl:automate:testnet` | All gates, reviewed seed, signer, budgets, and authenticated resume required |
| Verify/backup/restore the TTL database | `npm run ttl:db -- <verify\|backup\|restore> ...` | Offline database operation only |
| Run the liquidation bot with a personal/custom `.env` | `npm run liquidation:dev:env` | Controlled by `.env` and safety gates |
| Verify a local Quickstart deployment | `npm run local:assurance` | Off |
| Execute local TTL assurance | `npm run ttl:assurance:local` | Ephemeral local signer/network only |
| Run the compiled liquidation bot | `npm run build && npm run liquidation:start` | Controlled by supplied environment |
| Run the production container | `docker compose -f deploy/docker-compose.yml up -d` | Controlled by protected environment |

## Custom configuration

Personal configuration belongs in `.env`, which is intentionally gitignored because it may contain
credentials. Start from the general local template:

```sh
cp .env.example .env
```

For custom testnet monitoring, start from the public preset instead:

```sh
cp .env.testnet .env
npm run liquidation:dev:env
```

Important variables:

| Variable | Purpose | Safe default |
| --- | --- | --- |
| `LUCENT_ENV` | Selects `local`, `testnet`, or `mainnet` validation rules | `local` |
| `LUCENT_DEPLOYMENT_FILE` | Lucent deployment manifest with contract IDs and Wasm hashes | Required |
| `LUCENT_RPC_URLS` | Ordered comma-separated read RPCs | Manifest RPC or required override |
| `LUCENT_SUBMIT_RPC_URL` | The single endpoint used to submit a signed transaction | First read RPC |
| `RESOLUTION_RPC_QUORUM` | Read RPC observations required for liquidation recovery, including source-sequence checks | `1` |
| `LUCENT_HORIZON_URL` | Horizon endpoint used for account/balance reads | Optional |
| `VIEWER_PUBLIC_KEY` | Existing public account used for read-only simulations | Required |
| `DATA_PATH` | Persistent SQLite database | `./data/lucent-liquidation.sqlite` |
| `EXECUTION_ENABLED` | Enables the execution worker | `false` |
| `ALLOW_TESTNET_EXECUTION` | Second testnet execution gate | `false` |
| `LIQUIDATOR_SECRET` | Dedicated liquidator secret seed | Empty; required only for execution |
| `MIN_SIGNER_BALANCE_STROOPS` | Minimum native balance required for execution readiness | `50000000` |
| `MAX_TRANSACTION_FEE_STROOPS` | Hard cap for simulated total transaction fee | `10000000` |
| `WARNING_RATIO_BPS` | Near-liquidation threshold relative to MCR | `11000` |
| `POLL_INTERVAL_MS` | Soroban event and effective-price poll interval | `5000` |
| `RECONCILE_INTERVAL_MS` | Full sorted-trove reconciliation interval | `300000` |
| `RPC_PROBE_INTERVAL_MS` | `getHealth` probe interval for the read RPCs | `30000` |
| `REDEMPTION_SIGNER_BACKEND` | Redemption signer implementation: `local-secret` or `unix-socket` | `local-secret` |
| `REDEMPTION_SIGNER_PUBLIC_KEY` | Public key pinned for the external redemption signer | Empty |
| `REDEMPTION_SIGNER_SOCKET_PATH` | Absolute Unix socket for the external signer sidecar | Empty |
| `REDEMPTION_SIGNER_TIMEOUT_MS` | External signer health/sign request deadline | `5000` |
| `REDEMPTION_RPC_TIMEOUT_MS` | Read RPC request deadline | `10000` |
| `REDEMPTION_RPC_FAILURE_THRESHOLD` | Transport failures before endpoint cooldown | `2` |
| `REDEMPTION_RPC_COOLDOWN_MS` | Failed read endpoint cooldown | `30000` |
| `REDEMPTION_RESOLUTION_RPC_QUORUM` | RPC observations required for recovery | `1` |
| `REDEMPTION_SUBMIT_RPC_TIMEOUT_MS` | Pinned submit RPC request deadline | `30000` |

See [`.env.example`](.env.example) for the full configuration surface.

## Controlled testnet execution

`npm run liquidation:monitor:testnet` can never submit transactions. Execution requires a personal untracked `.env`, a
dedicated funded testnet signer, and both explicit gates:

```dotenv
LUCENT_ENV=testnet
LIQUIDATOR_SECRET=<DEDICATED_TESTNET_SECRET>
EXECUTION_ENABLED=true
ALLOW_TESTNET_EXECUTION=true
FAST_MODE=false
```

Start that configuration with:

```sh
npm run liquidation:dev:env
```

Before enabling it, verify the deployment manifest and live Wasm hashes, confirm monitor-only
readiness, stop every other process that could use the signer, and obtain approval for the exact
test trove and oracle change. Run exactly one replica for each signer and SQLite database. Follow
the [controlled testnet checklist](docs/runbook.md#controlled-testnet-liquidation); never experiment
with execution on shared-user positions.

Aquarius liquidity is not required for liquidation. Lucent first offsets debt against the Stability
Pool and redistributes any remainder. The Aquarius testnet pool is useful for starUSD market and peg
testing only; see [the runbook](docs/runbook.md#aquarius-testnet-liquidity).

## Local Quickstart assurance

Docker Compose, Stellar CLI 27, Rust, Cargo, `jq`, and `curl` are required. From `bot/`:

```sh
ASSURANCE_PROFILE=testnet npm run local:assurance
ASSURANCE_PROFILE=testnet npm run ttl:assurance:local
```

Both commands build the contracts and bootstrap scripts in the current checkout (`..` from
`bot/`), with an optional `LUCENT_REPO_PATH` override. No source archive or old Git history is
required. Local manifests record the checkout commit and actual built Wasm hashes. The local
build profile is accepted only with the Standalone network passphrase and loopback endpoints;
it cannot authorize a testnet or mainnet deployment.

The harness starts digest-pinned Quickstart with testnet-shaped Soroban limits and verifies
readiness, event cursors, repeated reconciliation, metrics, and active-trove enumeration. TTL
assurance also verifies built Wasm hashes, renews static and persistent entries, and checks crash
recovery and database backup/restore. Generated accounts and state stay under ignored `.local/`
directories. `ASSURANCE_PROFILE=unlimited` is a diagnostic mode, not release evidence.

Public-network compatibility is pinned separately to mainnet and the current Reflector testnet.
The older mock-oracle deployment is unsupported; its manifest remains a historical record.
Common generated bindings and independent XDR test vectors retain their original provenance,
while changed interfaces are decoded from the approved deployment's Wasm spec. To regenerate
bindings, `scripts/generate-bindings.sh` uses `../target/wasm32v1-none/release`; review generated
changes and update their provenance before use.

## HTTP API and metrics

| Endpoint | Purpose |
| --- | --- |
| `GET /health/live` | Process liveness |
| `GET /health/ready` | RPC, synchronization, compatibility, and execution readiness |
| `GET /metrics` | Prometheus metrics |
| `GET /v1/execution` | Sanitized execution, signer-balance, lease, and recovery status |
| `GET /v1/branches` | Current state for every configured branch |
| `GET /v1/branches/:branch/candidates` | Near-liquidation or liquidatable troves |
| `GET /v1/branches/:branch/troves` | Persisted branch troves |
| `GET /v1/branches/:branch/troves/:id` | Live refresh of one trove |

`/v1/execution` never returns the signer address, secret, transaction hash, or signed envelope.

RPC URLs carry the provider API key, so no keeper puts one on a metric or in a response. The
`endpoint` label of `lucent_rpc_healthy`, `lucent_redemption_rpc_*` and `lucent_ttl_rpc_*` is
`fp=<12 hex of sha256(full URL)> host=<host[:port]>`; build it only with `endpointLabel()` in
`src/shared/stellar/rpc-url.ts`. Match on the `host` part, or on the whole value for one endpoint.

## RPC request budget

All three keepers read from one Soroban RPC, and paid plans meter requests. Every keeper counts
the requests it sends, by JSON-RPC method and outcome, at the one transport boundary
(`createRpcServer`):

| Keeper | Requests | Response bytes | Back-off and quota gauges |
| --- | --- | --- | --- |
| Liquidation | `lucent_rpc_requests_total` | `lucent_rpc_response_bytes_total` | `lucent_rpc_{rate_limited,quota_exhausted,backoff_seconds}` |
| Redemption | `lucent_redemption_rpc_requests_total` | `lucent_redemption_rpc_response_bytes_total` | `lucent_redemption_rpc_{...}` |
| TTL | `lucent_ttl_rpc_requests_total` | `lucent_ttl_rpc_response_bytes_total` | `lucent_ttl_rpc_{...}` |

Labels are `service`, `role` (`read` or `submit`), `method` and `outcome` (`ok`, `rpc_error`,
`http_429`, `http_4xx`, `http_5xx`, `http_other`, `timeout`, `network`, `oversize`, `malformed`,
`backoff`, a request refused locally while backing off and never sent, or `queue_timeout`, a request
the client-side limiter could not start in time, also never sent). A browsable estimate of
your hourly volume is `sum(increase(lucent_rpc_requests_total{outcome!="backoff"}[1h]))`. The executors
send through the client of their process's submit pool, so the counters (`role="submit"`), the
back-off gate and readiness cover the executors' own requests too: simulations, fee stats, account
and signer-balance reads, transaction submission and status lookups.

### Measured volume

`bot/test/rpc-request-budget.test.ts` runs one steady-state cycle of each keeper, in its
`config/mainnet-*.env.example` configuration with one XLM branch and one trove, against a loopback
fake Soroban RPC (real wire format, real SDK, real keeper code; no network). Print the table with
`RPC_BUDGET_REPORT=1 npx vitest run test/rpc-request-budget.test.ts`. The same test asserts the
per-cycle request count by method, so a change that reintroduces a redundant call fails CI. Hourly
figures assume a ledger every 5.5 s. A `getAccount` is a `getLedgerEntries` on the wire.

| Keeper (monitor-only) | Before: per cycle | Before: per hour | After: per cycle | After: per hour |
| --- | --- | --- | --- | --- |
| Liquidation, 5 s tick | 28: `getEvents` 1, `getLatestLedger` 1, `getAccount` 13, `simulateTransaction` 13 | 21,324 | 15 on a new ledger (`getEvents` 1, `getHealth` 1, `simulateTransaction` 13); 2 when none closed (`getEvents` 1, plus one `getHealth` that confirms it) | 10,309 |
| Redemption, quote snapshot | 30: `getLatestLedger` 2, `getAccount` 14, `simulateTransaction` 14 | 22,320 | 17 (`getHealth` 3, `simulateTransaction` 14), every 30 s | 2,160 |
| TTL, hourly audit | 3 `getLedgerEntries` | 63 | unchanged | 63 |
| **Total** | | **43,707** | | **12,532** |

Response bytes fall from about 4 GiB/h to under 4 MiB/h (`getLatestLedger` returns and decodes a
full ledger, about 1.9 MB, since SDK 16). The earlier code-and-config estimate of 21,000 to 28,000
requests per hour was right for redemption (22,320) but missed the liquidation keeper: its 5 s tick
re-reads 13 contract values for the effective price and policy, each costing a `getAccount` and a
simulation, so it sent 21,324 an hour, not 2,000 to 3,000. With execution enabled the redemption
monitor keeps its 5 s cadence and spends 11,433 an hour (down from 22,320), including the 120 an
hour of the submit endpoint's probe. An execution-enabled liquidation keeper adds one
`getLedgerEntries` per tick for the signer balance through its executor's client, 720 an hour
(10,309 + 720 = 11,029); the redemption and TTL executors send nothing between actions, apart from
the TTL readiness check's signer-balance read, one request per `/health/ready` request.

At the after figures the keepers still send about 9 million requests a month, almost all of it the
liquidation policy refresh (13 simulations per ledger). Size the plan for that, or raise
`POLL_INTERVAL_MS`, which trades detection latency for volume one for one and is not raised by
default because a liquidatable trove should be seen within about one ledger.

Reductions that are not made yet, with the saving expected at today's single branch and trove:

- Liquidation: read only the price every ledger (1 simulation) and the other 12 policy values when
  an event, a price change or a short timer says they may have moved. About 10,300 to roughly 2,000
  requests an hour. It needs the stored policy to carry the values the price read does not refresh,
  and a decision on how stale the interest accrual of a trove may be between full reads.
- Liquidation: cache version, risk-parameter, pause-guardian and bootstrapping reads (7 of the 13)
  until an upgrade, risk or role event or the next full reconcile, bypassed on every execution
  path. About 4,600 an hour.
- Redemption: cache the registry's identity reads (`version`, `star_usd`, `get_tokens`,
  `get_branch`) for monitor snapshots only, expiring after a few minutes. About 480 an hour at the
  30 s cadence, 2,600 at 5 s.
- Liquidation and redemption: replace per-function simulations with one `getLedgerEntries` over the
  contracts' storage keys, which needs a storage-layout decoder per contract. The lens (below) is the
  way this repository batches reads instead: computed views (accrued interest, price fetches) cannot
  be rebuilt from raw storage without re-implementing the contracts.

### Lens reads (optional, off by default)

A Soroban transaction invokes one host function, so there is no native multicall. The optional
**lens** (`contracts/lucent-lens`) is a stateless, read-only contract that performs a keeper's
monitoring views as cross-contract calls inside one simulation and returns them as a typed struct.
Each field is `Ok(value)`, `Failed(code)` or `Skipped`, so one failing sub-read neither hides the
others nor reads as a value. It has no storage, admin, upgrade path or authorization and takes the
protocol addresses as arguments (the keeper passes the ones from its pinned deployment manifest).

**It feeds monitoring only.** The liquidation keeper's per-ledger policy refresh and the redemption
monitor (readiness and quotes) may read through it. Everything that signs, or fixes a transaction's
contents, keeps reading each value from the protocol contracts, one call at a time, at prepare time:
the liquidation worker's pre-sign policy and trove re-reads, `verifyBranch`, full reconciliation and
event refreshes, operator commands, and the redemption execution service, cycle planner and atomic
worker. `test/lens-sign-safety.test.ts` asserts this behaviourally (a lens that invents a
liquidatable trove leads to no `prepare`, no signature, no submission) and by source (no signing
module mentions the lens or `readMonitoring*`).

Enable it by setting both of these (blank means off, and setting one alone fails startup):

| Variable | Default | Meaning |
| --- | --- | --- |
| `LUCENT_LENS_CONTRACT_ID` | unset | The deployed lens contract |
| `LUCENT_LENS_WASM_HASH` | unset | SHA-256 of the reviewed lens Wasm; the keeper reads the deployed Wasm and compares |
| `LENS_CROSS_CHECK_INTERVAL_MS` | `60000` | How often the lens view is compared with the individual reads |
| `LENS_FALLBACK_COOLDOWN_MS` | `300000` | How long individual reads are used after a lens failure |
| `LENS_MAX_TARGETS` | `8` | Troves per branch a redemption view walks (the contract caps it at 16) |

How a lens read is trusted:

1. The first lens read of a branch, and then one every `LENS_CROSS_CHECK_INTERVAL_MS`, runs the lens
   **and** the individual reads, compares every value a decision could depend on (ledger numbers
   aside), and returns the **individual** result. A disagreement is looked at once more (two reads can
   straddle a ledger); a second disagreement stops lens reads for the cooldown. A lens that wrongly
   reports "nothing to do" is therefore never believed for longer than one interval, and the full
   reconcile (every `RECONCILE_INTERVAL_MS`, individual reads) rewrites the stored state as well.
2. The deployed lens Wasm is read from the chain and its SHA-256 compared with
   `LUCENT_LENS_WASM_HASH` before the first lens read and at every cross-check, the way the protocol
   contracts are verified. The lens has no upgrade function, so a contract ID cannot change its code.
3. Any lens failure (a failed field, a malformed result, a version it does not know, a simulation
   error such as a budget overrun, a different Wasm hash, a disagreement) falls back to individual
   reads for the cooldown. It is never silent: `lucent_lens_fallbacks_total{reason}`
   (`lucent_redemption_lens_*` for the redemption keeper), `lucent_lens_active`,
   `lucent_lens_cross_checks_total{outcome}`, a `lens_fallback` alert, and a `notes` entry in
   `/health/ready` (`"<branch>: lens reads are off, using individual reads until ...: <reason>
   (<detail>)"`). Notes do not make the keeper unready: it is correct, only more expensive.
4. An RPC failure (transport, HTTP status, throttling) is not a lens failure. It fails the read exactly
   as the individual reads would, and sends no second round of requests into a throttled endpoint.
5. A redemption walk the lens cut short (it returns at most `LENS_MAX_TARGETS` troves) costs one cycle
   of individual reads, not a cooldown.

The lens is used only for the reviewed mainnet-v1 ABI and any deployment whose BranchManager exposes
`fetch_price`; against a contract set without it every read fails closed into the fallback. More than
five branches are read individually (the contract's `MAX_BRANCHES`).

Price reads are not pure. `BranchManager::fetch_price`, `redemption_state`, `redemption_price`, and
what they call on the price feed, refresh the feed's accepted quote and can commit a permanent
price-feed failure when *executed*. The lens calls them, so a real (non-simulated) lens transaction
would do exactly what the same permissionless call already does; it holds and forwards no authority
and cannot give a caller anything a direct call does not. The keeper only simulates it.

**Deploying the lens is an owner decision, and nothing here deploys it.** To enable it on mainnet:

1. Build the Wasm reproducibly (`stellar contract build --locked --optimize`; the CI `wasm` job prints
   every hash) and record its SHA-256 in the release notes. It is 38,962 bytes.
2. Upload and deploy it from any funded account. There is no constructor and no admin to hand over:
   `stellar contract upload` then `stellar contract deploy --wasm-hash <hash>` (or `deploy --wasm`).
   Simulated against mainnet's current fee settings (2026-11-25): about 36.1 XLM for the upload
   (almost all of it rent for 39 KB of persistent code, partly refundable) and about 0.02 XLM for the
   instance. Recurring cost is rent: the code entry and the instance need their TTL extended, as for
   every other Lucent contract. The TTL keeper does not yet include the lens (see the PR notes); an
   archived lens only makes the keeper fall back, it cannot make it wrong.
3. Verify the deployed Wasm hash on chain against the release notes, then set
   `LUCENT_LENS_CONTRACT_ID` and `LUCENT_LENS_WASM_HASH` for the keepers. Roll back by clearing them.

Locally, `e2e/scripts/deploy-lens-local.sh` deploys the lens next to the protocol contracts that
`e2e/scripts/bootstrap-local.sh` creates (local network only; it refuses any other passphrase).

Measured with the lens on (same harness, same assumptions; the cross-check ticks are counted in
addition to the per-ledger cycles, so the figures are slightly pessimistic):

| Keeper | Lens off: per hour | Lens on, cross-check 60 s (default): per cycle, per hour | Lens on, cross-check 300 s: per hour |
| --- | --- | --- | --- |
| Liquidation, 5 s tick | 10,309 | 2 on a new ledger (`getEvents` 1, `simulateTransaction` 1); 18 on a cross-check tick; 2,880 | 2,016 |
| Redemption, quote every 30 s | 2,160 | 2 (`getHealth` 1, `simulateTransaction` 1); 20 on a cross-check tick; 1,560 | 600 |
| Redemption, execution cadence 5 s | 11,433 | 2,815 | 1,855 |

The per-ledger `getHealth` of the individual policy read is gone too: the simulation reports the
ledger it ran against. Of what remains with the lens on, the largest parts are the event poll (744 an
hour, unchanged), the cross-check (13 to 14 simulations a minute at the default), and the 5-minute
full reconcile (17 simulations).

Resources of one lens call on the optimized Wasm of the production protocol with the dual-provider
price feed (Protocol 29 host, `tools/mainnet-fork-tests`; mainnet's per-transaction limits are 400M
instructions, 40 MiB of memory, 200 read entries and 400 footprint entries):

| Call | Instructions | Memory | Read entries |
| --- | --- | --- | --- |
| `liquidation_view`, 2 or 10 troves (flat in troves) | 15.8M (4%) | 7.6 MB (18%) | 26 |
| `redemption_view`, 1 branch, 1 trove walked | 41.8M (10%) | 15.2 MB (36%) | 33 |
| `redemption_view`, 1 branch, 8 troves walked | 57.4M (14%) | 19.2 MB (46%) | 47 |
| `redemption_view`, 1 / 2 / 3 branches, walk 4 (single-source feed) | 24M / 51M / 85M | 8 / 16 / 24 MB | 29 / 46 / 52 |

On the repository's own local network (Quickstart, real Wasm, `e2e/scripts/bootstrap-local.sh` plus
`deploy-lens-local.sh`; `simulateTransaction` resources, which include the RPC's 4% + 50,000
instruction margin): `liquidation_view` takes 12.7M instructions, 16 footprint entries and no read
bytes, against 13.6M for the thirteen individual simulations it replaces (the saving is requests,
not CPU); `redemption_view` takes 27.3M instructions and 23 entries for one trove, 44.4M and 37
entries for eight, 46.9M and 39 for nine. Contract code is not charged as read bytes on either
network (a read-only simulation of mainnet's `redemption_state`, 22 footprint entries, reports 0 read
bytes and 9.7M instructions).

Each trove walked adds about 2M instructions and 0.5 MB, each extra branch more than the one before
(the registry's rate preview re-reads every branch), which is why the contract caps the walk at 16
troves and the branches at five. A call that would exceed a limit fails as a whole, and the keeper
falls back; it can never return a partial answer as complete.

### When the liquidation keeper skips a refresh

The 5 s tick skips the policy refresh (13 simulations) only when everything agrees that no ledger
closed since the stored policy was read: the `getEvents` tip is not ahead of it and has not gone
backwards, an independent `getHealth` is not ahead of it either, and the stored policy is younger
than one ledger interval (`LEDGER_INTERVAL_MS`, 6 s: mainnet closes a ledger every 5 to 6 s). A tip
that stalls on empty pages therefore cannot hide a price move for longer than one more tick; a
failed `getHealth` or a regressing tip refreshes at once. `/health/ready` reports
`<branch> ledger progress unknown: no new ledger observed for Ns` when no source has shown a new
ledger for 30 s (`LEDGER_PROGRESS_TIMEOUT_MS`).

### Knobs

| Variable | Keeper | Default | Effect on volume |
| --- | --- | --- | --- |
| `POLL_INTERVAL_MS` | Liquidation | `5000` | Event poll, and policy refresh on each new ledger (see "When the liquidation keeper skips a refresh"); not below ledger cadence |
| `RECONCILE_INTERVAL_MS` | Liquidation | `300000` | Full sorted-trove reconciliation (about 20 requests each) |
| `RPC_PROBE_INTERVAL_MS` | Liquidation | `30000` | `getHealth` probe of every read RPC (was the poll interval) |
| `REDEMPTION_POLL_INTERVAL_MS` | Redemption | `30000` while `REDEMPTION_EXECUTION_ENABLED=false`, else `5000` | Quote snapshot (17 requests); skipped when no ledger closed |
| `REDEMPTION_MAX_SNAPSHOT_AGE_MS` | Redemption | `15000`, or two poll intervals if longer | Readiness freshness bound; must be at least two poll intervals. Set alone, the poll interval is chosen to fit it (the default cadence if the bound holds two of them, else 5 s, else `age / 2`), so a pre-existing `REDEMPTION_MAX_SNAPSHOT_AGE_MS=15000` still starts; only an explicit incompatible pair fails |
| `REDEMPTION_DEPENDENCY_POLL_INTERVAL_MS` | Redemption | `30000` | `getHealth` probes and signer/recovery gauges (was 5 s) |
| `TTL_AUDIT_INTERVAL_MS` | TTL | `3600000` | Audit; the dependency probe runs every `min(audit interval, 60 s)` |

A slower probe only delays the `lucent_*_rpc_healthy` gauges and the matching alerts. Every
execution path re-reads what it signs and re-probes its RPCs first.

### RPC request limiter

Averages are not what a provider plan enforces. Plans also cap requests per second, and a keeper that
sends a dozen simulations at once (a startup snapshot, a policy refresh on every ledger) is throttled
by a plan whose hourly volume it never approaches. On mainnet about a quarter of the thirteen
simulations of a liquidation refresh came back HTTP 429, any 429 failed that startup or refresh, the
429 gate (below) closed the endpoint, and the keeper never became ready. Every keeper therefore paces
its own requests to the endpoint, at the one transport boundary (`createRpcServer`), so every client
of one endpoint in the process shares one budget: the pool's reads, the contract clients, the probes,
and the executors, whose client is the submit pool's. The read pool and the submit pool of the same
URL share one limiter as well.

- **Concurrency cap**: at most `RPC_MAX_CONCURRENCY` requests in flight.
- **Rate cap**: a token bucket of depth 1, so at most `RPC_MAX_REQUESTS_PER_SECOND` requests start per
  second and they start evenly spaced (5 per second: one every 200 ms), never in a burst. `0` turns
  pacing off (a private node, a local network); the concurrency cap and the queue still apply.
- **Queue**: first come, first served within a priority class. A request that cannot start before its
  deadline fails with `RpcQueueTimeoutError` and **sends nothing**.
- **Adaptation**: a rate-limit 429 (not quota exhaustion) multiplies the effective rate by 0.5, down
  to a floor of one fifth of the configured rate (at least 0.25 requests/s), and holds all starts for
  the provider's `Retry-After` (1 s when it gives none, 5 s at most). The answers to requests that were
  sent together count once. Each success after 5 s without a throttle raises the rate by 5% of the
  configured one, back to the configured rate. `lucent_*_rpc_limiter_effective_rate` shows it.

Variables, per keeper (liquidation: unprefixed; redemption: `REDEMPTION_`; TTL: `TTL_`):

| Variable | Liquidation | Redemption | TTL | Meaning |
| --- | --- | --- | --- | --- |
| `RPC_MAX_CONCURRENCY` | `4` | `4` | `2` | Requests in flight (1 to 64) |
| `RPC_MAX_REQUESTS_PER_SECOND` | `5` | `3` | `1` | Requests started per second (0 to 1000; 0 = unpaced) |
| `RPC_QUEUE_TIMEOUT_MS` | `15000` | `15000` | `15000` | Longest a background read waits to start (100 to 300000) |
| `RPC_EXECUTION_QUEUE_TIMEOUT_MS` | `3000` | `3000` | `3000` | Longest a request that acts on chain waits to start (100 to 10000) |
| `RPC_READ_RETRIES` | `2` | `2` | `2` | Repeats of an idempotent read answered with a rate-limit 429 (0 to 5; 0 disables) |

The names are `REDEMPTION_RPC_MAX_REQUESTS_PER_SECOND`, `TTL_RPC_MAX_REQUESTS_PER_SECOND` and so on.
Invalid values stop the keeper at startup. `config/mainnet-*.env.example` carries them.

**Defaults and why.** The three keepers share one provider key, but each process has its own limiter,
so the per-second values of the three keepers **must add up to less than the plan's requests per
second**. Providers commonly allow 10 to 25 per second; the defaults take 5 + 3 + 1 = 9, which fits
the smallest common plan (10) and leaves the rest as headroom. The shares follow the work:

| Keeper | Steady-state cycle | Share | Why |
| --- | --- | --- | --- |
| Liquidation | 15 requests per new ledger (13 simulations, `getEvents`, `getHealth`) | 5/s | Must see a refresh within a ledger: the last request of the cycle starts at 14 / 5 = 2.8 s, its answer (about 0.1 to 0.3 s) at about 3.1 s, against a ledger of 5 to 6 s. Measured in `test/rpc-provider-plan.test.ts` with 300 ms answers: 3.3 s |
| Redemption | 17 per quote snapshot, every 30 s monitoring (every 5 s with execution on) | 3/s | Monitoring: 17 / 3 = 5.7 s, once per 30 s (0.6 requests/s on average). With execution on, the 5 s cadence asks for 3.4 requests/s: refreshes then run back to back, about every 6 s, inside the 15 s freshness bound; give it 4 on a plan that has them |
| TTL | 3 per hourly audit, a probe a minute | 1/s | A handful of requests an hour |

At 5 per second the liquidation refresh fits a ledger, so the choice "small plan or fast refresh" does
not arise at these numbers. A plan of 10 per second is the smallest these defaults fit. On a plan of
5 per second the three keepers cannot all have a margin: 2 + 1 + 1 = 4 leaves the liquidation
refresh at (15 - 1) / 2 = 7 s, more than a ledger, so this is a choice between liquidation
correctness and the others' margin. Favour the liquidation keeper (for example 3 + 1 + 1, which
touches the limit: the occasional 429 is absorbed and slows the keeper down for a few seconds), turn
the lens on (its refresh is 2 requests, not 15), or give the keepers separate keys. A bigger plan
allows more: on 25 per second 12 + 8 + 2 refreshes in about 1.2 s.
Concurrency is the smaller guard: it only bounds how many answers can be outstanding at once.

**Priority.** Requests that are part of acting on chain go ahead of every queued background read:
`sendTransaction`, the status polls and quorum lookups of a submitted transaction, the readiness
probe before signing, and the prepare-time reads of an execution (the fresh policy and trove re-reads
and the contract verification of the liquidation worker, the redemption and TTL execution services'
re-quotes and re-audits, the account load, fee statistics, ledger sample and simulation). They are
tagged without a flag on any reader, in two ways: the executors' client from the pool
(`RpcPool.executionServerFor`, what `submitRpcServer` returns) carries execution priority by itself,
and the services that start an execution wrap their work in `runWithRpcPriority("execution", ...)`,
which travels with the asynchronous call chain (`AsyncLocalStorage`) to the readers and contract
clients below it. An enclosing scope beats the client's default (the liquidation worker's per-tick
signer-balance read stays `monitor`). Priority orders the queue and the deadline; it does not raise
the rate: the plan's limit is still the limit.

**Queue deadline and transaction validity.** A request's deadline starts when it reaches the
transport and covers the whole wait, including the wait for a retry; it does not cover the exchange,
which `*_RPC_TIMEOUT_MS` bounds as before. Background reads wait up to `RPC_QUEUE_TIMEOUT_MS`; acting
requests only `RPC_EXECUTION_QUEUE_TIMEOUT_MS` (3 s; at most 10 s by validation), because the
builders sample `getLatestLedger().closeTime` right before simulating and a transaction is valid for
30 to 600 s from that sample. A request that cannot start in time fails with a typed
`RpcQueueTimeoutError`, classified as an availability failure (`isRpcAvailabilityError`): the atomic
worker retries it as transient, the pool tries the next endpoint without counting it against the
endpoint's health, and the lens does not treat it as a lens failure. Nothing is sent, so nothing can
be sent twice. Time spent waiting cannot silently eat a validity window: each acting request waits at
most 10 s, and the guards that already compare the wall clock with the transaction's `maxTime` (the
atomic executor's `AtomicDeadlineTooCloseError` before signing; the chain itself for the rest) still
see whatever time is left.

**Cost of acting at the default rate.** A liquidation from a detected candidate to the submitted
envelope is about 50 requests, almost all of them the fresh re-reads: 15 for the policy
(`readBranchPolicy`), 24 to verify the twelve contracts' Wasm hashes, about 3 for the roles, one per
trove (up to 6), and 4 + 1 + 1 for prepare, the readiness probe and the submission. At 5 per second
that is about 10 s from detection to submission, 1 to 2 ledgers, where the same reads fired in
parallel took 1 to 3 s. This is the price of staying inside the plan; it is an estimate from the code,
not an end-to-end measurement. To cut it, raise `RPC_MAX_REQUESTS_PER_SECOND` as far as the plan
allows (at 15, about 3.5 s) and keep the lens on for monitoring so the other keepers need less.

Metrics (prefix `lucent_rpc`, `lucent_redemption_rpc` or `lucent_ttl_rpc`; labels `service` and
`priority` or the hashed `endpoint`, never a URL or key): `*_limiter_queue_depth` (gauge),
`*_limiter_effective_rate` (gauge, requests per second now), `*_limiter_wait_seconds` (histogram of
the time a request waited to start) and `*_limiter_rejected_total` (counter of requests refused for
queue timeout). The request counter gains the outcome `queue_timeout`, like `backoff`: refused
locally, never sent. Alert on a sustained non-zero queue depth, an effective rate below the configured
one for minutes, or any rejection.

A request the limiter delays is still one request: the counters in "Measured volume" do not change.
`RPC_BUDGET_REPORT=1 npx vitest run test/rpc-request-budget.test.ts` now also prints, per cycle, the
least time the default limiter needs to start it, next to the request counts.

### What the keepers do on 429

An HTTP 429, or a 503 with `Retry-After`, closes a per-endpoint gate in the transport. Every loop of
that keeper then fails locally and sends nothing until it reopens, including with a single endpoint
(the pool's circuit breaker never removes the only endpoint). The delay doubles with each
consecutive throttle (2 s base, 60 s cap, half of it random), is never shorter than `Retry-After`
(capped at 10 minutes), and ends with one recovery request; the first success reopens the gate at
once. The gate itself only refuses requests, it never repeats one, so transaction submission is still
sent at most once.

With the limiter in place a lone 429 no longer reaches the gate. When an idempotent read
(`simulateTransaction`, `getLedgerEntries`, `getEvents`, `getHealth`, `getLatestLedger`,
`getNetwork`, `getFeeStats`, `getTransaction`) is answered with a rate-limit 429, the transport
slows the limiter down (see "RPC request limiter"), waits the `Retry-After` (1 s when absent) and
sends the same read again, up to `RPC_READ_RETRIES` times, keeping its place in the queue, **without
closing the gate**. The 429 reaches the gate, exactly as before, when the read has used its retries,
when the delay is over 5 s or does not fit the request's deadline, when the request is the recovery
probe (a throttled probe must lengthen the back-off), and always for quota answers and for
`sendTransaction`, which is never repeated. A retry that finds the gate closed meanwhile (another
request's final 429) is refused locally like any other request and sends nothing. Tickets and
generations are unchanged: every attempt, a retry included, is admitted with a fresh ticket, so an
older success still cannot reopen a gate that a newer 429 closed.

Each pinned submit endpoint has one such transport state, shared by the process's executor (its
simulations, account and signer-balance reads, submission and status lookups), the probes, the
metrics and `/health/ready` (`submit rpc rate limited (backing off)`), so a 429 on the executor is
visible to the next readiness request. The gate never repeats a request. A refused
`sendTransaction` was never sent: the caller's existing path leaves the attempt send-started or ambiguous
and resolves it by status lookup, and nothing resubmits it. A refused status lookup throws, so the
caller sees "unknown, retry later" and never "not found". The atomic redemption watcher waits for
the gate's reopening time without spending its transient-failure budget.

A 402, or a 429 or 403 whose body names a quota, plan or credits, or whose `Retry-After` is an hour
or more, is quota exhaustion. `/health/ready` then lists `rpc quota exhausted` (otherwise
`rpc rate limited (backing off)`) once every endpoint is affected, the `*_rpc_quota_exhausted`
gauge is 1, and the keeper raises an `rpc-quota-exhausted` incident. The wording providers use is
not standardized, so alert on `*_rpc_rate_limited` too and check the provider dashboard.

### Choosing a plan and a second endpoint

- Count in the provider's units. Some plans weight `simulateTransaction`, `getEvents` and
  `getLedgerEntries` above one request, and a metered plan bills every request, including the ones
  that return 429.
- Start from the table: about 12,500 requests an hour (9 million a month; 13,300 with liquidation execution) for the three keepers on
  one XLM branch, plus a few requests per submitted transaction. Add headroom for troves and
  branches: the liquidation full reconcile adds one request per trove and the redemption target walk
  about two.
- To fail over, give a second provider in `LUCENT_RPC_URLS` (comma separated, in priority order);
  the pool falls back to it when the first is throttled, unhealthy or in cooldown, and each
  endpoint has its own back-off gate. `LUCENT_SUBMIT_RPC_URL` stays a single pinned endpoint by
  design. Keep `RESOLUTION_RPC_QUORUM` (and the redemption/TTL equivalents) at or below the number
  of read endpoints. A second endpoint raises the volume you pay for only while the first fails.

## Telegram and Loki

Set `LOKI_HOST` to mirror structured logs to Loki. `LOKI_BASIC_AUTH` accepts a `user:password`
credential and is never logged. Set `LOG_TELEGRAM_TOKEN` together with `LOG_TELEGRAM_CHAT_ID` for
warning and error notifications.

Set `BOT_TELEGRAM_TOKEN` to enable the interactive Telegram bot. It supports `/trove ID`, `/trove`,
`/troves`, `/price`, `/status`, and `/restart`. Multi-branch deployments receive an inline branch
picker. `/restart` is denied unless the chat ID appears in `TELEGRAM_ADMIN_CHAT_IDS`.

## Container deployment

Create a protected `.env`, set the host path for the reviewed deployment manifest, then run:

```sh
export LUCENT_DEPLOYMENT_FILE_HOST=/absolute/path/to/deployment.json
docker compose -f deploy/docker-compose.yml build
docker compose -f deploy/docker-compose.yml up -d
```

The container runs as a non-root user with a read-only filesystem, a small writable `/tmp`, and a
persistent SQLite volume. Docker checks liveness; an orchestrator should use `/health/ready` for
traffic and operational readiness. See [the deployment runbook](docs/runbook.md#container-deployment).

Redemption has a separate deployment unit, database volume, environment file, loopback port, and
protected runtime mount. It does not start the liquidation process:

```sh
export LUCENT_REDEMPTION_ENV_FILE=/absolute/path/to/redemption.env
export LUCENT_REDEMPTION_DEPLOYMENT_FILE_HOST=/absolute/path/to/deployment.json
export LUCENT_REDEMPTION_SECRETS_DIR_HOST=/absolute/path/to/protected-runtime-directory
docker compose -f deploy/docker-compose.redemption.yml up -d
```

Review the [keeper operations runbook](docs/runbook.md#redemption-and-ttl-operations) before deploying.

TTL has its own equivalent deployment unit and never starts the liquidation or redemption process:

```sh
export LUCENT_TTL_ENV_FILE=/absolute/path/to/ttl.env
export LUCENT_TTL_DEPLOYMENT_FILE_HOST=/absolute/path/to/deployment.json
export LUCENT_TTL_SECRETS_DIR_HOST=/absolute/path/to/ttl-runtime
docker compose -f deploy/docker-compose.ttl.yml up -d
```

Review the [keeper operations runbook](docs/runbook.md#redemption-and-ttl-operations) before enabling automation.

## Development and verification

From `bot/`, install dependencies and run the bot tests:

```sh
npm ci
npm test
```

If npm blocks dependency install scripts and tests report a missing `better-sqlite3`
native binding, run its install script explicitly, then retry:

```sh
npm run install --prefix node_modules/better-sqlite3
npm test
```

The Vitest suite uses local fixtures and mocks; it does not require Quickstart, a funded
signer, or a live testnet deployment. For the full bot checks and production build:

```sh
npm run check
npm run build
npm run validate:provenance
npm run scan:secrets
```

`npm run validate:provenance` checks the stack pins, current testnet pins, and generated-binding provenance. With
`LUCENT_REPO_PATH` set it also compares the checkout's testnet artifact hashes, and it fails closed:
the checkout's `deployments/testnet-xlm.json` must come from the pinned source commit. A checkout
that has moved past the pin can be run with `LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES=1`; that run
exits 0 only for the other checks, prints that the hashes were NOT verified, and is not a pass.

`npm run check` runs TypeScript checking, oxlint, oxfmt's formatting check, and the test suite.
Use `npm run format` to format source and tests, and `npm run lint:fix` to apply lint fixes.
Generated Stellar bindings are excluded from both tools. Configuration lives in
[`.oxlintrc.json`](.oxlintrc.json) and [`.oxfmtrc.json`](.oxfmtrc.json).
From the Lucent root, use `npm --prefix bot test` or `npm --prefix bot run check`.
Contract tests (`cargo test`) and the `e2e/` journeys run separately.

Bot workflows live in the repository root's `.github/workflows/` directory:

- [`bot-ci.yml`](../.github/workflows/bot-ci.yml) runs checks, tests, the production build,
  provenance validation, secret scanning, dependency auditing, and container checks on bot changes.
- [`bot-local-assurance.yml`](../.github/workflows/bot-local-assurance.yml) runs liquidation
  monitoring and TTL assurance against a local Quickstart using contracts built from the current checkout.
- [`bot-testnet-smoke.yml`](../.github/workflows/bot-testnet-smoke.yml) provides manually
  dispatched monitor-only smoke tests against the reviewed testnet deployment.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `EADDRINUSE` | Another process is using `PORT`; stop it or choose another port in a personal `.env`. |
| Viewer account error | `VIEWER_PUBLIC_KEY` must be an existing funded account on the selected network. |
| Price feed stale or failed | Execution fails closed. Refresh or redeploy an approved test oracle; never weaken readiness. |
| Contract compatibility failure | Compare live Wasm hashes with the reviewed manifest and compatibility allowlist. Do not bypass the check. |
| Keeper stays unready, logs 429 or `rpc rate limited (backing off)` | The provider plan's per-second limit is lower than the keepers' combined `RPC_MAX_REQUESTS_PER_SECOND` values (see "RPC request limiter"): lower them so the three add up to less than the plan, and check `*_limiter_effective_rate`. |
| `RPC request queue timeout` errors, `*_limiter_rejected_total` rising | The keeper asks for more requests than its rate allows (a large reconcile, a low rate). Raise `RPC_MAX_REQUESTS_PER_SECOND` if the plan has room, or `RPC_QUEUE_TIMEOUT_MS` for background reads; nothing was sent. |
| No healthy RPC | Verify network access and configure multiple ordered HTTPS URLs in `LUCENT_RPC_URLS`. |
| Database identity mismatch | Use a different `DATA_PATH` for a different network or deployment; never reuse transaction recovery state across networks. |
| Signer lease unavailable | Stop every other process using the signer and database, then investigate stale or unresolved attempts. |
| No liquidation candidates | The bot is healthy but every current trove is at or above MCR. Monitor-only mode will continue watching. |

## Security and production status

- Never commit `.env`, secret seeds, Telegram tokens, RPC credentials, or signed transaction data.
- Keep `.env`, RPC-header files, SQLite data, and backups owner-readable only.
- Use a dedicated low-balance liquidator account and exactly one active process for that signer.
- `EXECUTION_ENABLED` defaults to `false`; testnet submission has an additional explicit gate.
- Unknown contract versions, unapproved Wasm hashes, restoration-required simulations, excessive
  fees, stale prices, insufficient balance, and unresolved attempts block execution.
- Mainnet execution is off by default and needs explicit per-keeper opt-ins
  (`ALLOW_MAINNET_EXECUTION`, `REDEMPTION_ALLOW_MAINNET_EXECUTION`, `TTL_ALLOW_MAINNET_EXECUTION`;
  local secrets on mainnet also need `REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET` or
  `TTL_ALLOW_MAINNET_LOCAL_SECRET`). The owner approved the mainnet deployment on 2026-11-23 with
  relaxed rules: local secret keys instead of the external signer, one RPC provider instead of an
  approved multi-provider policy, and release evidence deferred (no real mainnet execution recorded).
  See [`docs/mainnet-relaxed-rules.md`](docs/mainnet-relaxed-rules.md) and
  [`docs/mainnet-interface-review.md`](docs/mainnet-interface-review.md). Only prefunded redemption
  is in scope on mainnet; the atomic and Aquarius paths stay blocked.

Process-lock acquisition uses an atomic `.lock.acquiring` directory to serialize stale-lock takeover.
If a process crashes during acquisition, subsequent starts fail closed. Stop every process using
that database and verify no acquisition is running before manually removing the orphaned
`<database>.lock.acquiring` directory. Ordinary dead-process `.lock` files are recovered automatically.

Operating runbooks:

- [`docs/runbook.md`](docs/runbook.md)
- [`docs/redemption-cycle-runbook.md`](docs/redemption-cycle-runbook.md)
- [`docs/redemption-atomic-runbook.md`](docs/redemption-atomic-runbook.md) — funded contract, one atomic transaction, no flash loans
