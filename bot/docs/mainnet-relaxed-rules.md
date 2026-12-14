# Mainnet keeper bots: relaxed release rules

The original release gate for running the keeper bots on mainnet required: an external production
signer, an approved multi-provider RPC policy, an approved mainnet deployment and compatibility
review, and completed release evidence. On 2026-11-23 the owner approved running the liquidation,
redemption and TTL keepers against the Lucent mainnet deployment with the relaxations below. They are
deliberate, flag-gated and default to off. Nothing here claims the original bar was met.

Mainnet deployment: `deployments/mainnet-xlm.json` (source commit
`7c2dfe8db70fb4c00e1e29c88ebf710ba56f2a3d`, `contract_version_policy: "mainnet-v1"`).

## What was relaxed

| Original gate | Now | Enabled by |
| --- | --- | --- |
| Mainnet signing only through the external Unix-socket signer; local secrets rejected | Redemption and TTL accept a local secret key on mainnet, like liquidation already did | `REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET=true`, `TTL_ALLOW_MAINNET_LOCAL_SECRET=true`; liquidation needs only its execution flag |
| Hard-disabled mainnet execution | Explicit opt-in per keeper | `ALLOW_MAINNET_EXECUTION=true`, `REDEMPTION_ALLOW_MAINNET_EXECUTION=true`, `TTL_ALLOW_MAINNET_EXECUTION=true` (in addition to the existing `*_EXECUTION_ENABLED` and submit switches) |
| Approved multi-provider RPC policy | One designated RPC provider serves reads and submissions; resolution quorum stays 1 | Default configuration; no flag |
| Mainnet deployment and compatibility approval | Owner approval of the mainnet build on the basis of the interface diff in `mainnet-interface-review.md`; exact commit and Wasm hashes are pinned | `MAINNET_CONTRACTS` in `src/shared/stellar/supported-contracts.ts` |
| Completed release evidence | Deferred. No real mainnet transaction has been executed; only read-only runs and simulations exist | n/a |

Alerting through Telegram is deferred. The keepers run with the Telegram variables blank.

Every other control is unchanged: fee caps, signer balance floors (execution needs the floor plus the
maximum fee), profit floor, the redemption approval requirement, operator-token rules for automation,
daily and emergency budgets, the single-signer lease/process lock, simulation and authorization-scope
checks, and exact Wasm-hash verification before execution.

## Flags

All default to `false`; each missing flag produces a configuration error that names it.

| Flag | Effect |
| --- | --- |
| `ALLOW_MAINNET_EXECUTION` | With `EXECUTION_ENABLED=true` and `LIQUIDATOR_SECRET`, lets the liquidation keeper sign and submit on mainnet |
| `REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET` | Permits `REDEMPTION_REDEEMER_SECRET` in a mainnet configuration, even when execution is off |
| `REDEMPTION_ALLOW_MAINNET_EXECUTION` | With `REDEMPTION_EXECUTION_ENABLED=true`, permits redemption execution on mainnet |
| `TTL_ALLOW_MAINNET_LOCAL_SECRET` | Permits `TTL_KEEPER_SECRET` in a mainnet configuration, even when execution is off |
| `TTL_ALLOW_MAINNET_EXECUTION` | With `TTL_EXECUTION_ENABLED=true`, permits TTL renewal on mainnet (submission also needs `TTL_SUBMIT_ENABLED=true`) |

Whenever a mainnet keeper builds its local signer, it logs one warning line, "MAINNET RELAXED
SIGNER RULE IN EFFECT", naming the keeper and its public signer key. No secret material is logged.

## Scope limits

- Only the prefunded redemption mode is in scope. The atomic (`redemption-atomic`) and Aquarius
  cycle paths, and `redemption-cycle-reconcile`, remain blocked on mainnet (no reviewed Aquarius
  deployment exists for mainnet); configuring `REDEMPTION_FUNDING_MODE=aquarius` or
  `REDEMPTION_CYCLE_EXECUTION_ENABLED=true` with mainnet execution is rejected.
- The supported lists are exact matches: one source commit and one Wasm hash per contract, with
  registry/BranchManager/TroveManager/SortedTroves/feed version 1. Any other commit, hash or version
  stays incompatible.
- The mainnet manifest has no historical event origin. TTL persistent-state renewal needs the
  reviewed inventory seed below; without it the TTL keeper still audits and can renew the 30 static
  instance and code targets.

## Risks of the relaxed rules

- A local secret key sits in the keeper's environment file and process memory. Host compromise,
  container escape or a leaked backup exposes it. The three keeper accounts hold small balances, which
  bounds but does not remove the loss; a compromised redemption key can also spend starUSD it holds.
- One RPC provider is a single point of failure and of trust: it can withhold state, serve stale
  ledgers, or fail during a submission. Transaction resolution by hash uses the same provider.
- The RPC URL embeds an API key. Treat it as a secret; it appears only in the environment file.
- The mainnet contracts were reviewed through a specification diff and live read-only runs, not
  through end-to-end mainnet execution. The first real liquidation, redemption or renewal is the
  first test of the signing path on mainnet.
- Funding: execution needs the signer balance to reach the floor plus the maximum fee (6 XLM with the
  defaults) for the redemption and TTL keepers, which were funded with 5 XLM; the redemption keeper
  also needs a starUSD trustline and balance.

## What remains to restore the original bar

1. A production signer: run the keepers with `*_SIGNER_BACKEND=unix-socket` and remove the local
   secrets and the `*_ALLOW_MAINNET_LOCAL_SECRET` flags.
2. An approved RPC policy: independent read providers, a resolution quorum above one, and a pinned
   submission endpoint.
3. Release evidence: a recorded mainnet liquidation, redemption and TTL renewal (or review waiver),
   restart and recovery drills, and Telegram alerting.
4. Reproduce the mainnet Wasm hashes from source (the manifest records `dirty: true`).
5. Atomic redemption on mainnet needs reviewed Aquarius addresses and its own approval.

## Reviewed TTL inventory seed

`bot/scripts/ttl-inventory-seed.ts` writes the seed read-only. It scans every event of the five
contracts the TTL keeper replays and refuses to write a seed if any event could introduce a batch
manager, Stability Pool depositor or surplus claimant. On 2026-11-23 the scan from ledger 65520000
found only initialization, role-binding, bootstrap-trove and mint events, so the actor lists are
empty.

```sh
cd bot
LUCENT_DEPLOYMENT_FILE=../deployments/mainnet-xlm.json LUCENT_RPC_URL=<MAINNET_RPC_URL> \
  node --import tsx scripts/ttl-inventory-seed.ts --from-ledger 65520000 --out ./data/mainnet-ttl-inventory-seed.json \
  --reviewer "<reviewer name>"
```

Copy the file into the directory mounted at `/run/secrets/lucent-ttl`, set
`TTL_INVENTORY_SEED_FILE=/run/secrets/lucent-ttl/mainnet-ttl-inventory-seed.json` and
`TTL_INVENTORY_SEED_SHA256=<printed sha256>`. The default reviewer text states that no human review is
recorded; pass `--reviewer` once a person has checked the output. The seed is bound to the manifest
fingerprint, so it must be regenerated if the manifest changes. If protocol activity creates actors
before the keeper first starts, rerun the script; it fails loudly instead of emitting an incomplete
seed, and a manually enumerated seed is then required.

## Running the keepers

Build once, then use one environment file per keeper (copy from `bot/config/mainnet-*.env.example`,
keep them untracked and mode 600). Examples assume the repository root is `$REPO` and commands run
from `$REPO/bot`.

```sh
# Liquidation keeper (API on PORT, default 3000; the compose file publishes it on all interfaces).
LUCENT_ENV_FILE=./.env.mainnet.liquidation \
LUCENT_DEPLOYMENT_FILE_HOST=$REPO/deployments/mainnet-xlm.json \
  docker compose -p lucent-mainnet-liquidation -f deploy/docker-compose.yml up -d --build

# Redemption keeper (127.0.0.1:3001). The secrets directory is mounted read-only; it may be empty.
LUCENT_REDEMPTION_ENV_FILE=./.env.mainnet.redemption \
LUCENT_REDEMPTION_DEPLOYMENT_FILE_HOST=$REPO/deployments/mainnet-xlm.json \
LUCENT_REDEMPTION_SECRETS_DIR_HOST=/srv/lucent/redemption-secrets \
  docker compose -p lucent-mainnet-redemption -f deploy/docker-compose.redemption.yml up -d --build

# TTL keeper (127.0.0.1:3002). Put the reviewed seed in the secrets directory.
LUCENT_TTL_ENV_FILE=./.env.mainnet.ttl \
LUCENT_TTL_DEPLOYMENT_FILE_HOST=$REPO/deployments/mainnet-xlm.json \
LUCENT_TTL_SECRETS_DIR_HOST=/srv/lucent/ttl-secrets \
  docker compose -p lucent-mainnet-ttl -f deploy/docker-compose.ttl.yml up -d --build
```

Use a distinct `-p` project name per network so the volumes of other environments are never reused.
Read-only checks without Docker: `node --env-file=<file> --import tsx src/entrypoints/redemption-one-shot.ts`
prints the redemption quote; `src/entrypoints/ttl-one-shot.ts` prints the TTL plan.
