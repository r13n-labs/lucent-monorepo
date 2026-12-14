# Redemption-cycle runbook

Run commands from `Lucent/bot/` unless a step specifies otherwise.

For the funded contract that completes the cycle in **one transaction**, use the
[atomic redemption runbook](redemption-atomic-runbook.md). The commands below are
the legacy wallet-funded, three-transaction implementation.

## Release boundary

The cycle starts and ends in a configured seven-decimal classic settlement asset. The current
testnet preset uses test USDC, buys starUSD through one pinned Aquarius stable pool, redeems through
Lucent's XLM branch, and sells the exact XLM result through a freshly quoted Aquarius route.
Mainnet execution is hard-disabled.

Fixed sizing remains the default. `REDEMPTION_SIZING_MODE=automatic` requires
explicit `REDEMPTION_SIZING_MIN_BASE_UNITS`, `REDEMPTION_SIZING_MAX_BASE_UNITS`,
`REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT`, and `REDEMPTION_CYCLE_DAILY_SPEND_LIMIT`.
Amounts use seven decimals. The worker evaluates a bounded candidate ladder and
rechecks quotes, profit, capital, and spending limits before signing.

`REDEMPTION_REQUIRE_APPROVAL=false` permits unattended qualifying cycles after
authenticated resume; it does not enable submission by itself. Automatic workers
start paused and revoke pending approvals. Use one dedicated account, database,
and worker: spending limits are database-scoped and must not be bypassed by
replacing the database. The three transactions remain separate; estimated profit
is not guaranteed, and unresolved receipts require reconciliation before new work.

## Preconditions

1. Use a dedicated funded Stellar account and a database path used by exactly one process.
2. Create the settlement-asset trustline and prefund `buy input + settlement reserve`. Trustline
   creation is deliberately outside the automated cycle because it is another transaction with a
   separate recovery boundary.
3. Review and pin the settlement code, issuer, and derived SAC; Aquarius router address and Wasm;
   direct buy pool address and index/hash; allowed sell pool addresses; and allowed pool Wasm hashes.
4. Set a transaction fee cap high enough for authoritative Soroban simulations but low enough for
   the three-cap initial profit reserve to remain meaningful.
5. Keep enough XLM for the configured signer reserve plus three complete transaction fee caps.
6. Keep `REDEMPTION_CYCLE_EXECUTION_ENABLED=false` until the submission-disabled cycle reports
   `SimulationOnly` with no blockers.
7. For a production-oriented deployment, use the external signing configuration and complete the
   testnet drill in the [keeper operations runbook](runbook.md#redemption-and-ttl-operations);
   never place a production seed in the bot.

## Safe command sequence

Export `REDEMPTION_AQUARIUS_BUY_POOL_ID` and `REDEMPTION_AQUARIUS_BUY_POOL_HASH` before provisioning
or simulating. The preset leaves both blank. The helper checks both values against the Aquarius
pools for test USDC and the starUSD issuer in `config/testnet-xlm.json` before quoting a swap.

```sh
npm run redemption:cycle:provision:testnet

REDEMPTION_VIEWER_PUBLIC_KEY=<ACCOUNT> \
REDEMPTION_AMOUNT_BASE_UNITS=<AMOUNT> \
REDEMPTION_MAX_TRANSACTION_FEE_STROOPS=<CAP> \
npm run redemption:cycle:simulate:testnet

REDEMPTION_REDEEMER_SECRET=<DEDICATED_TESTNET_SECRET> \
REDEMPTION_AMOUNT_BASE_UNITS=<AMOUNT> \
REDEMPTION_MAX_TRANSACTION_FEE_STROOPS=<CAP> \
npm run redemption:cycle:execute:testnet -- --cycle-id testnet-cycle-001
```

The provisioning helper is dry-run unless `REDEMPTION_PROVISION_APPLY=true`. The checked-in local
identity runner is only for reproducing the documented dedicated testnet account; it requires
`REDEMPTION_CYCLE_APPLY=true`, a stable `REDEMPTION_CYCLE_ID`, and must not be used as a production
signing design.

The simulation command uses `./data/testnet-redemption-cycle-simulation.sqlite`, separate from the
execution database. Preserve that separation when overriding env values. Simulation-only code
refuses to alter an active execution cycle.

The submitted one-shot requires a stable `--cycle-id`. Reuse exactly the same ID after a crash,
timeout, or lost terminal output. A terminal durable ID is returned as-is; it cannot create a
second economic cycle.

## Automation controls

`npm run redemption:cycle:automate:testnet` starts the service paused. Use the authenticated status,
resume, approve, and pause endpoints documented in the README. Approval is scoped to the full cycle
configuration and consumed immediately before the buy signature. It is not consumed by a rejected
quote or simulation. That approval commits the buy and permits policy-controlled completion of the
same cycle; later legs do not request another approval. Approval is rejected while a cycle is
active, cooldown is in force, or unresolved exposure is latched.

Pause behavior is stage-aware:

- An unsigned buy, redemption, or sale is not initiated while paused.
- A signed/submitted/ambiguous transaction is always reconciled, because ignoring it would make
  inventory ownership less certain.
- After reconciliation, the next unsigned leg remains paused.

## Recovery matrix

| Durable state | Meaning | Automatic action |
| --- | --- | --- |
| `Created` | Profitable plan persisted; no capital committed | Recheck control before buy |
| `Buying` | Buy may be unsigned, signed, or submitted | Resolve persisted buy attempt |
| `Bought` | starUSD inventory is confirmed | Recheck pause, then redeem |
| `Redeeming` | Redemption may be unsigned, signed, or submitted | Resolve deterministic redemption attempt |
| `Redeemed` | XLM inventory is confirmed | Requote sale and recheck guarded economics |
| `Selling` | Sale may be unsigned, signed, or submitted | Resolve persisted sale attempt |
| `Confirmed` | All three legs confirmed | Enforce cooldown before another cycle |
| `Failed` | Buy conclusively did not commit capital | New cycle may be approved after retry policy |
| `ManualIntervention` | Inventory or transaction outcome requires an operator | Persistent latch blocks every new cycle |

Never delete or edit the SQLite database to clear `ManualIntervention`. First reconcile the public
transaction hashes and token balances, decide how to unwind any inventory, and record the incident.

Stop the automation process and preview reconciliation without mutating attempts, cycles, or
reconciliation records. Opening an older database may still apply the repository's normal schema
migrations, so take a SQLite-aware backup first:

```sh
REDEMPTION_VIEWER_PUBLIC_KEY=<CYCLE_ACCOUNT> \
npm run redemption:cycle:reconcile:testnet -- \
  --cycle <CYCLE_ID> \
  --operator <OPERATOR_ID> \
  --note "Reconciled every original leg and retained the incident evidence."
```

Review the complete output. Add `--apply` only when the identity, receipts, fees, balances,
residuals, and outcome are correct. The command appends an immutable record. `VerifiedClosed`
releases the latch only when every original leg is conclusive and derived starUSD and collateral
residuals are both zero. `VerifiedExposed` records a checkpoint but keeps the latch closed.

After a separately reviewed manual unwind or treasury transfer, preview and then apply a
neutralization against the latest `VerifiedExposed` checkpoint:

```sh
REDEMPTION_VIEWER_PUBLIC_KEY=<CYCLE_ACCOUNT> \
npm run redemption:cycle:reconcile:testnet -- \
  --cycle <CYCLE_ID> \
  --operator <OPERATOR_ID> \
  --note "Verified residual removal against transfer events and post-action balances." \
  --neutralize \
  --checkpoint <RECONCILIATION_ID> \
  --external-tx <TRANSACTION_HASH>
```

Repeat with `--apply` only after the preview is `VerifiedNeutralized`. Release requires successful
post-checkpoint transactions from the exact signer, standard token-transfer events proving the
outbound residual amounts, and matching on-chain balance decreases. Multiple transactions use one
`--external-tx` argument per hash. The command never signs or submits an unwind.

Recover the complete append-only audit trail at any time with:

```sh
npm run redemption:cycle:reconcile:testnet -- --cycle <CYCLE_ID> --list
```

## Economic interpretation

The first gate values the sell minimum and subtracts the exact buy input plus three full transaction
fee caps converted at the guarded XLM/settlement rate. After redemption, the bot requotes the actual
collateral amount and replaces completed-leg caps with their exact simulated maximum fees. Any
unredeemed or excess starUSD is valued at zero, which makes the recorded profit conservative.

The durable `maximumFeeBudget*` and `conservativeProfitAfterMaximumFees` fields use simulated
maximum transaction fees. Phase 6A additionally records exact `actualFeeStroops` from final
transaction-result XDR. `estimatedActualFeeCostSettlement` and
`estimatedNetProfitAfterActualFees` convert those XLM fees at the realized collateral-sale rate;
the names intentionally identify this as a valuation estimate rather than settlement accounting.

Aquarius testnet pools have artificial balances and prices. A positive testnet result verifies
transaction mechanics and controls only; it is not a deployable market strategy.

See the [operations runbook](runbook.md#redemption-and-ttl-operations) for execution,
recovery, and release procedures.
