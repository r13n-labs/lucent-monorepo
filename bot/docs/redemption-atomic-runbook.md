# Funded atomic redemption

Run commands from `Lucent/bot/` unless a step specifies otherwise.

The executor holds USDC. The bot selects a profitable size and approved Aquarius route,
then submits **one transaction** calling `execute`. That invocation buys starUSD,
redeems it through Lucent, and sells the received XLM for USDC. A failed step or
insufficient final profit reverts the entire cycle; network fees can still be charged.

```text
Bot: quotes → size selection → complete simulation → durable signed journal → submit
Contract: USDC → starUSD → Lucent redemption → XLM → USDC + profit
```

Deployment, initial funding, owner configuration and withdrawals are separate setup or
administration transactions. Each redemption cycle itself is one transaction. There
are no flash loans. Available capital is the executor's USDC balance; the bot wallet
only needs XLM for network fees. Profits remain in the executor for future cycles.

## Design and boundaries

`contracts/redemption-executor` is an independent Soroban implementation. The local
Ebisu `Redeemer.sol` reference and Liquity's [published arbitrage-bot example](https://www.liquity.org/blog/liquity-gr9-hackathon-winners)
informed the separation between an off-chain searcher and an atomic executor. No
Solidity implementation was copied, and this is not a claim that every Liquity bot
uses the same architecture. Stellar supports [cross-contract invocations](https://developers.stellar.org/docs/build/smart-contracts/example-contracts/cross-contract-call).

- Immutable token, registry, router and buy-pool addresses; constructor initialization.
- Owner pauses/unpauses, rotates the operator and withdraws supported assets to itself.
  Withdrawals require pause. There is no upgrade, owner-transfer, arbitrary-call,
  allowance, flash-loan or payout callback API.
- Operator alone executes cycles. It cannot withdraw or change the owner.
- Exact authorizations cover the nested buy-pool swap and token transfers. Unit tests
  use actual Stellar asset contracts and explicitly scoped operator/owner mock auth;
  they do not use `mock_all_auths`.
- Consecutive nonce, deadline of at most 120 seconds, positive input/profit and checked
  arithmetic. Sell routes have at most four hops, canonical token ordering, continuity,
  no repeated token and USDC as their final token.
- Every leg is checked against actual balance changes. Only newly purchased starUSD
  and newly redeemed XLM may fund this cycle. Full redemption is required. Bought
  starUSD above the redemption amount is limited to 2%; the residual stays in custody.
- On-chain USDC profit must cover the bot's conservative XLM fee reserve plus its
  minimum net profit (the greater of its absolute minimum and percentage margin,
  rounded up). The USDC balance increase itself is **gross**, because network
  fees are paid by the operator in XLM. The conversion of those fees is an estimate.
- Off-chain deployment/role checks and router/pool Wasm and address allowlists remain
  mandatory. The final USDC balance guard additionally protects executor capital.
- The journal saves the signed envelope before any submit. A restart resolves or
  resends that exact envelope. It does not build a replacement for a pending cycle.
  Recovery validates the signature, executor call, authorization, route, request
  amounts and saved plan; confirmed receipts must satisfy the signed request.
  RPC disagreement or an advanced account sequence/contract nonce without a receipt
  stops execution for investigation. Keep the same journal across restarts.

This release submits only on testnet. Core Lucent contracts were not changed.
The bot currently requires one native-XLM branch and a registry iteration limit of
one. It skips sizes that cannot be completely redeemed within that limit. This is
the supported deployed Lucent topology; adding collateral branches or broader trove
traversal requires a separate integration change.

Sizing is implemented once in `RedemptionCyclePlanner`, shared by the atomic and
legacy entrypoints. Atomic planning budgets one network fee and reads the executor's
inventory. It does not construct the legacy execution services or a temporary legacy
database. `AtomicRedemptionWorker` owns polling/recovery, `AtomicExecutor` owns Stellar
encoding/signing, and `AtomicStore` owns durable state.

## Build and test

Use Node 26 (Active LTS) for the installed native SQLite binding, and the pinned Rust 1.95.0 toolchain.

```sh
npm run check
cd contracts/redemption-executor
cargo fmt --check
cargo clippy --locked --lib -- -D warnings
cargo test --locked
cargo build --locked --release --target wasm32v1-none
```

Commit the Cargo lockfile. This crate has its own workspace so its dependency pins
and build profile are independent of Lucent's core contracts. Root Bot CI includes
an executor job in `.github/workflows/bot-ci.yml`.

The deployment script uses `--optimize=false` and records the exact uploaded file's
hash. Rebuilds on another machine/toolchain path can embed different diagnostic
strings even with the same Rust version. Do not replace an existing deployment's
Wasm pin with a fresh local build hash. The recorded testnet deployment is in
`config/redemption-executor-testnet.json`; migration build details are in the review.

## Local testnet configuration

The monorepo uses `bot/` as the working directory. Private environment files, SQLite
journals and raw evidence archives from the former standalone checkout are not part
of this PR. Stop the old worker before starting this one. Preserve the existing
atomic journal and its spend history: either use a deliberate verified SQLite backup
and restore, or point `REDEMPTION_ATOMIC_DATA_PATH` to its existing absolute path.
`REDEMPTION_ENV_FILE` can select the existing private environment file by absolute
path. Do not start a fresh journal for an already used executor/operator.

The prepared private file is `.env.redemption-atomic`; never commit it. It contains
the same reviewed Lucent/Aquarius configuration and small demonstration sizing policy,
plus the executor ID, Wasm hash, owner, separate journal path and evidence output path.
Secrets are loaded from the existing Stellar CLI identity, not written into this file.
All execution gates in the file default to false.

The 0.1–0.4 starUSD candidate range, 0.5 USDC daily spend limit and one-hour cooldown
are **demonstration settings**, not recommended production economics. Automatic sizing
chooses the highest estimated net profit among the eligible candidate sizes. It can
select the configured upper bound repeatedly when that is the best eligible candidate.
It does not claim a global optimum. Quotes, liquidity impact, remaining daily budget,
available inventory, fee reserve and protocol readiness all constrain selection.
`REDEMPTION_CYCLE_MAX_EXCESS_STARUSD_BPS` must be at most `200` in atomic mode; a
smaller configured value is enforced by the signed contract request too.

The saved journal counts successful and pending USDC spend over the preceding 24 hours.
After a roughly 0.404 USDC demonstration, its remaining 0.5-USDC daily budget will not
fund another minimum-size cycle. Do not delete the journal to bypass that limit. Use a
deliberate revised operator budget when authorizing additional demonstrations, or wait
for the rolling window. Stale price data or unprofitable prices correctly produce no trade.

Keep the legacy worker stopped and use one process per signer/atomic journal. The atomic
entrypoint does not fall back to three separate transactions. Other services and the
legacy evidence remain separate.

## Run and capture evidence

Owner commands use the identity that owns the recorded testnet contract. First unpause
the contract when you intend to run it:

```sh
stellar contract invoke --network testnet --source lucent-redemption-bot-v2 \
  --id CBEJSTM7MGFQW42Z2JTZT7HQLD6YAFEPS35ECM55ORLSS6TKALGRMNG5 \
  -- set_paused --paused false
```

Simulate once, with no transaction submission:

```sh
npm run redemption:atomic:testnet
```

Submit one automatically sized cycle, then exit:

```sh
REDEMPTION_ATOMIC_APPLY=true npm run redemption:atomic:testnet
```

Monitor and execute eligible cycles automatically until Ctrl-C:

```sh
REDEMPTION_ATOMIC_APPLY=true npm run redemption:atomic:testnet -- --watch
```

An explicit launch with `APPLY=true` enables this worker. There is no extra HTTP resume
step in the atomic entrypoint. Its on-chain owner pause remains authoritative.

- Paused, cooldown and no-trade conditions are logged and rechecked in watch mode.
  A policy rejection logs `atomic_no_trade` with the sizing blockers.
- Temporary transport errors, RPC unavailability, stale quotes and rejected execution
  simulations are retried in watch mode with exponential backoff capped at 60 seconds.
  Six consecutive transient failures stop the worker with the journal intact.
- `TRY_AGAIN_LATER` retries the same signed envelope, reconciling before each send.
  The executor configuration and pause state are checked again before rebroadcast.
- Changed code/roles, unexpected authorization or receipts, corrupt journal data,
  ambiguous transaction results, state restoration requirements and confirmed on-chain
  failures stop execution for inspection. Never auto-delete a journal or blindly loop
  restarts after these errors.
- Ctrl-C and SIGTERM stop new work. If signing is already underway, its durable
  checkpoint can complete, then the worker exits without a new broadcast. The launcher
  forwards both signals. A transaction already broadcast must still be reconciled.

One-shot simulation/execution exits on a transient failure so the calling operator
sees the error. It can also exit successfully without trading when paused, cooling
down or blocked by policy: only `atomic_confirmed` proves a completed trade.

After an interruption, read-only reconciliation uses the existing journal:

```sh
npm run redemption:atomic:testnet -- --reconcile
```

If still pending and not expired, the normal execution command can resubmit the **same
signed transaction**. Reconciliation never spends funds or signs a new transaction.

Capture `atomic_sizing`, `atomic_simulated`, `atomic_signed`, `atomic_submitted`, and
`atomic_confirmed` terminal lines. The confirmation includes the single transaction
hash, ledger, exact receipt amounts and actual network fee. The configured evidence
directory also receives the plan, receipt, envelope, result and result metadata. Share
only confirmed transaction evidence; keep pending signed envelopes and the SQLite
journal private. Open the hash on `stellar.expert/explorer/testnet/tx/<hash>` and inspect
the one top-level `execute` operation and nested token/protocol events.

Independently verify a confirmed hash against Horizon and RPC, decode actual before/after
SAC balances from transaction metadata, and check the deployed Wasm:

```sh
node --import tsx scripts/verify-redemption-atomic-testnet.ts <confirmed-hash> <evidence-directory>
```

To stop further executions, Ctrl-C then pause on chain:

```sh
stellar contract invoke --network testnet --source lucent-redemption-bot-v2 \
  --id CBEJSTM7MGFQW42Z2JTZT7HQLD6YAFEPS35ECM55ORLSS6TKALGRMNG5 \
  -- set_paused --paused true
```

The owner can withdraw USDC or residual starUSD/XLM while paused with `withdraw --asset
<token-contract> --amount <seven-decimal-base-units>`. The recipient is always the owner.
Fund the contract using the standard USDC SAC `transfer` from the owner's account to
the executor address; the executor does not need a classic trustline.

## Before production

Use a separately secured owner and a dedicated operator; the demonstration uses one
test identity for both. Audit the new executor and execution path, choose approved
mainnet dependencies and routes, arrange a signer that permits the new
`lucent-atomic-redemption` intent, and set budgets from inventory, available liquidity,
profit after fees and operational loss tolerance. Preserve RPC reconciliation policy,
backups and a single active worker. Monitor instance/code/token TTL and restore expired
state through an explicit maintenance workflow. Active successful executor operations
extend instance TTL; read-only monitoring does not. Mainnet submission remains disabled
until a separate reviewed release changes that restriction.
