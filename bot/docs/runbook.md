# Lucent Liquidation Bot Runbook

Run commands from `Lucent/bot/` unless a step specifies otherwise.

This runbook covers local assurance, shared-testnet monitoring, controlled testnet execution,
deployment, recovery, and key rotation. The safety model in `technical-spec.md` remains
authoritative.

## Release gate

Before deploying a commit:

1. Run `npm ci`, `npm run check`, `npm run build`, `npm run validate:provenance`, and
   `npm run scan:secrets`.
2. Build the production image with `docker build -t lucent-bots:<commit> .`.
3. Run `npm run local:assurance` with `ASSURANCE_PROFILE=testnet`.
4. Complete the shared-testnet monitor-only soak.
5. For a release that enables execution, complete the controlled testnet liquidation checklist.
6. Record the image digest, Lucent deployment fingerprint, source commit, contract hashes, signer
   public key, and approver. Never record the signer secret.

Mainnet execution remains disabled in configuration until the Phase 4 release evidence is reviewed.

## Local Quickstart

Set `LUCENT_REPO_PATH` when Lucent is not the parent `..` directory, then run:

```sh
LUCENT_REPO_PATH=/absolute/path/to/Lucent \
ASSURANCE_PROFILE=testnet \
npm run local:assurance
```

The harness starts the digest-pinned Quickstart image with testnet-shaped Soroban limits, bootstraps
Lucent, starts this bot without a secret, and verifies readiness, event-checkpoint monotonicity,
repeated reconciliation, metrics, and active-trove enumeration. Use
`ASSURANCE_KEEP_QUICKSTART=true` only while debugging. `ASSURANCE_PROFILE=unlimited` is a fast
diagnostic profile and is not release evidence.

## Shared testnet: monitor only

Use a funded public viewer account. Do not configure `LIQUIDATOR_SECRET`.

```sh
LUCENT_ENV=testnet \
LUCENT_DEPLOYMENT_FILE=/absolute/path/to/Lucent/deployments/testnet-xlm.json \
LUCENT_RPC_URLS=https://soroban-testnet.stellar.org \
LUCENT_SUBMIT_RPC_URL=https://soroban-testnet.stellar.org \
LUCENT_HORIZON_URL=https://horizon-testnet.stellar.org \
LUCENT_NETWORK_PASSPHRASE='Test SDF Network ; September 2015' \
VIEWER_PUBLIC_KEY=<FUNDED_PUBLIC_KEY> \
EXECUTION_ENABLED=false \
DATA_PATH=/var/lib/lucent-liquidation/state.sqlite \
npm run liquidation:start
```

Run the release soak from a second shell:

```sh
SMOKE_BASE_URL=http://127.0.0.1:3000 \
SOAK_DURATION_SECONDS=1800 \
SOAK_MIN_RECONCILIATIONS=2 \
npm run smoke:testnet
```

The soak must remain ready, observe at least two full reconciliation timestamps, never regress an
event checkpoint, and match persisted Active troves to the contract-reported active count. A stale
or failed price feed is a valid fail-closed result, but it does not satisfy the release soak; refresh or
redeploy the approved test branch instead of weakening readiness.

Local assurance sets `SOAK_READY_TIMEOUT_SECONDS=30` so a sample can wait through the worker's
deliberate readiness pause during full reconciliation. Persistent HTTP 503 responses still fail
with their last reason, and failed assurance prints the bot log before cleanup. Release soaks
default to `SOAK_READY_TIMEOUT_SECONDS=0`, which fails immediately on any readiness loss.

## Aquarius testnet liquidity

Aquarius liquidity is not a prerequisite for liquidation: Lucent first offsets debt against the
Stability Pool and redistributes any remainder. A starUSD/stablecoin pool is nevertheless useful for
peg and market-integration tests.

The repository includes a testnet-only, dry-run-first setup command. It derives starUSD from the
Lucent manifest, pins the reviewed Aquarius router, validates the router's live pool-creation token
and amount, preserves an XLM reserve, and signs through a named Stellar CLI identity without
exporting its seed:

```sh
LUCENT_DEPLOYMENT_FILE=/absolute/path/to/Lucent/deployments/testnet-xlm.json \
AQUARIUS_LP_IDENTITY=<FUNDED_TESTNET_IDENTITY_WITH_STARUSD> \
npm run setup:aquarius:testnet
```

Review the exact SAC addresses, account balances, acquisition bounds, and action. Set
`AQUARIUS_APPLY=true` only after that review. The apply path creates missing AQUA/USDC trustlines,
acquires exact-output test assets with a 2% maximum-input guard, creates the 10 bps stable pool if
absent, and seeds an empty pool. A seeded reviewed pool is a verified no-op on later runs. Never use
this command with a mainnet manifest or production funds.

See Aquarius's official [testnet guide](https://docs.aqua.network/developers/testing-on-testnet.md)
and [network-address reference](https://docs.aqua.network/developers/reference/addresses-and-networks.md)
when reviewing the pinned values.

## Controlled testnet liquidation

Only use a disposable branch or one explicitly approved for destructive testing. Never change the
oracle or liquidate shared-user troves without separate approval.

1. Record the branch manifest and live Wasm hashes.
2. Fund a dedicated signer with only the XLM needed for reserve, authorization, and bounded fees.
3. Create an anchor/survivor and a separate risky trove owned by test accounts.
4. Confirm monitor-only readiness and that `/v1/execution` is disabled.
5. Obtain approval to move the test oracle price.
6. Stop every process that can use the signer, then set `LIQUIDATOR_SECRET`,
   `EXECUTION_ENABLED=true`, and `ALLOW_TESTNET_EXECUTION=true` in the protected secret backend.
7. Start exactly one replica and observe one persisted attempt and one `LiquidationBatch` event.
8. Verify the receipt totals, trove status, compensation balance, event cursor, metrics, and empty
   unresolved-attempt list.
9. Disable execution, remove the secret, and restore or redeploy the disposable environment.

If any hash, role, version, fee, authorization tree, or restoration check fails, do not bypass the
gate. Preserve the database and investigate.

## Container deployment

Copy `.env.example` to a protected environment file and set
`LUCENT_DEPLOYMENT_FILE_HOST=/absolute/path/to/deployment.json`. Then:

```sh
docker-compose -f deploy/docker-compose.yml build
docker-compose -f deploy/docker-compose.yml up -d
```

The service runs as a non-root user with all Linux capabilities dropped, a read-only root
filesystem, a small `/tmp`, and one persistent SQLite volume. `/health/live` is the container health
check; orchestration readiness must use `/health/ready`. Production permits one replica per signer
and database.

## Recovery and incident handling

- **Stale progress after redemption:** compare `/health/ready`, `/v1/branches` and
  `/v1/execution` on the private keeper endpoint. TroveManager's `active_count`
  includes both Active and Zombie Troves. Only Active Troves belong in SortedTroves.
  Preserve the keeper database and cursor. Check for unresolved attempts, stop the
  sole writer, and back up the database with its WAL before replacing the worker.
  Verify the updated build with execution off first. Check the sorted IDs, zombie
  pointer, total open count and advancing event and policy ledgers. If any open
  position is unaccounted for, recover its history before enabling execution.
  Confirm readiness and a new full reconciliation before resuming the approved
  execution configuration. Never run two workers with the same signer.
- **Read RPC outage:** keep the process running. Readiness becomes false and the worker retries with
  bounded restart backoff. Restore at least one approved read endpoint.
- **Signed:** preserve the database. An execution-enabled restart may submit that exact persisted
  envelope once after reacquiring the signer lease.
- **SendStarted, Submitted, or Ambiguous:** never delete the attempt or manually rebuild it. Recovery
  polls the persisted hash. If bounds expire and the source sequence advanced without a located
  hash, keep the signer isolated for investigation.
- **Compatibility block:** capture the observed contract/hash/version. Regenerate bindings and
  update the committed compatibility record and deployment manifest. A raw manifest edit does not
  clear the block.
- **CannotRedistribute:** the bot suppresses the unchanged protocol state. It retries only after
  relevant trove, active-count, zombie, or Stability Pool state changes.
- **Alert transport outage:** protocol alerts remain in the SQLite outbox and retry after transport
  recovery.
- **Database loss or corruption:** disable execution. Restore the database and WAL files as one
  consistent, owner-only backup before starting. Never start from an empty database while the old
  signer might have an unresolved transaction.

## Redemption and TTL operations

Use separate dedicated signers, SQLite databases, and ports for the keepers. Start with
`npm run redemption:monitor:testnet` or `npm run ttl:monitor:testnet`; these commands force
execution off. Check `/health/ready` and the corresponding `/v1/redemption/status` or
`/v1/ttl/status` before considering execution. The bundled testnet TTL preset intentionally
remains unready for persistent renewal until its historical inventory is supplied and verified.

Keep signer secrets and operator tokens in a protected, ignored `.env.*.local` file and load
them into the process environment. The tracked `.env.testnet` contains public configuration
only. Simulation must succeed before explicit execution; keep simulation and live recovery
databases separate. Reuse the exact `--attempt-id` and database after an interrupted one-shot.
Keep automation paused while investigating incidents or unresolved signed attempts.

For external signing, select the keeper's `unix-socket` backend, pin its public key and absolute
socket path, and leave its inline secret empty. Restrict socket access to the bot and signer.
The signer must enforce the complete signing intent; validate key identity, policy rejection,
outage, and recovery on testnet before enabling it. Provider-specific KMS/HSM adapters are not
included. Do not switch submit endpoints after an ambiguous submission or recreate an attempt
to bypass recovery. Restore the required read-RPC quorum before allowing new signatures.

Stop the only process using a database before maintenance. These commands verify integrity
and restore to a **new** path; they do not overwrite the live database. Run from `bot/`, with
owner-only permissions on the backup directory:

```sh
npm run ttl:db -- verify --file ./data/lucent-ttl.sqlite
npm run ttl:db -- backup --file ./data/lucent-ttl.sqlite --output ./data/ttl-backup.sqlite
npm run ttl:db -- restore --file ./data/ttl-backup.sqlite --output ./data/ttl-restored.sqlite

npm run redemption:db -- verify --file ./data/lucent-redemption.sqlite
npm run redemption:db -- backup --file ./data/lucent-redemption.sqlite --output ./data/redemption-backup.sqlite
npm run redemption:db -- restore --file ./data/redemption-backup.sqlite --output ./data/redemption-restored.sqlite
```

Verify the restored database, then explicitly configure `TTL_DATA_PATH` or
`REDEMPTION_DATA_PATH` to use it. Start monitor-only and verify the network, deployment,
signer association, and unresolved attempts before controlled recovery. Never fall back to an
empty database with a previously active signer. Backups can contain signed transactions and
must remain private. `npm run ttl:assurance:local` exercises local renewal, crash recovery,
and verified backup/restore without a public-network signer.

## Key rotation

1. Disable execution and wait for `/v1/execution` to report zero unresolved attempts.
2. Stop the only replica and verify its process/database lease is released.
3. Fund a new dedicated account and update the protected secret and minimum-balance policy.
4. Archive the old signer/database association; do not reuse that database with a different network.
5. Start monitor-only, verify compatibility and readiness, then explicitly re-enable execution.
6. Remove authority and excess funds from the old test account according to the environment policy.

## Evidence to retain

- Commit and container image digest.
- `npm run check`, provenance, secret scan, dependency scan, and Docker scan output.
- Local testnet-limits assurance logs.
- Shared-testnet soak summary.
- Controlled liquidation hash and decoded totals, without signed-envelope XDR or secrets.
- Deployment manifest fingerprint and compatibility approval.
