# Native-XLM testnet runbook

This runbook deploys Lucent's first branch on public testnet with the native-XLM
Stellar Asset Contract. New deployments use
[`testnet-xlm-reflector-v2.json`](../../config/branches/testnet-xlm-reflector-v2.json)
and schema-14 compatible artifacts. The historical deployment profile is
[`config/branches/testnet-xlm-reflector.json`](../../config/branches/testnet-xlm-reflector.json):
Lucent's SEP-40 adapter reads Reflector's existing external-markets testnet oracle
with a 720-second maximum source age. Missing or invalid replies can trigger
permanent shutdown sooner. The mock profile remains available for tests that
require deliberate price changes.

The current deployment, created on 2026-10-08, is recorded in
[`deployments/testnet-xlm.json`](../../deployments/testnet-xlm.json). Its
`live_feed_checks` and `public_testnet_verification` sections record signed
borrowing, collateral withdrawal, repayment, redemption, and owner closure
against the real feed. The admin bootstrap trove remains open. Use
`LUCENT_ENV_FILE=.env.testnet.reflector.local` with the locally generated
identities. The previous mock deployment is preserved in
[`deployments/archive/2026-10-08-schema10-testnet-xlm-mock.json`](../../deployments/archive/2026-10-08-schema10-testnet-xlm-mock.json).

The browser config points to the new contracts with mock controls disabled.
The hosted frontend and indexer still require a separate rollout; an indexer
binding for the old contracts must not be reused.

The workflow separates irreversible and mint-authorizing operations into
explicit review gates:

1. `deploy.sh` builds and deploys every contract, including the branch-local
   TroveNFT; transfers the `starUSD` SAC admin; binds the
   controller, permanently disables the classic issuer, and performs every
   one-time branch binding. It writes a deterministic JSON manifest and stops
   before granting branch-registration authority.
2. `verify.sh` performs read-only bytecode, asset, admin, and mutual-binding
   checks against that manifest.
3. `propose-branch.sh` sets the registry's coordinator exactly once and
   proposes the reviewed branch record.
4. `activate-branch.sh` immediately activates the constructor-approved initial
   XLM record. Its one-time exemption is consumed, and every later collateral
   retains the registry's 24-hour timelock. Public minting is still paused.
5. `bootstrap-branch.sh` opens the first, strongly collateralized trove as
   the Lucent admin, verifies its ownership from TroveNFT, and only then enables public
   minting.
6. `smoke-native-xlm.sh` opens a real borrower-owned trove and withdraws part
   of its XLM, proving native custody in both directions without WXLM.
7. `journey-suite.sh` uses three dedicated accounts to prove the **full
   reversible core journey matrix**: lifecycle, authorization failure, mint
   pause policy, TroveNFT transfer, interest-delegate set/remove, Stability
   Pool offset/gain/withdrawal, liquidation surplus, full redistribution, and
   bounded normal redemption. It restores the reviewed mock price and cleans
   up every active trove it creates. The [local E2E suite](../../e2e/README.md)
   covers the corresponding Quickstart flows. Irreversible shutdown and terminal price-feed
   failure are intentionally excluded.

## Identities and trustlines

Create and fund four separate Stellar CLI identities on testnet:

```sh
stellar keys generate lucent-admin --network testnet
stellar keys generate lucent-starusd-issuer --network testnet
stellar keys generate lucent-treasury --network testnet
stellar keys generate lucent-borrower --network testnet

stellar keys fund lucent-admin --network testnet
stellar keys fund lucent-starusd-issuer --network testnet
stellar keys fund lucent-treasury --network testnet
stellar keys fund lucent-borrower --network testnet
```

The optional public journey suite requires three additional funded identities
configured as `LUCENT_JOURNEY_A_SOURCE`, `LUCENT_JOURNEY_B_SOURCE`, and
`LUCENT_JOURNEY_C_SOURCE`. They must be distinct from all deployment accounts.

The issuer is a one-time bootstrap identity for the classic asset
`starUSD:<issuer>`. It must not equal the protocol admin or treasury. After the
controller is installed as SAC admin, `deploy.sh` verifies that authorization,
revocation, and clawback flags are disabled, sets the issuer's master weight to
zero, and proves that no positive-weight signer remains. This is irreversible
and closes the independent classic-payment mint path; ongoing protocol minting
is performed by `StarUSDController` when authorized branch contracts create
debt.

The scripts create `starUSD` trustlines for the treasury, bootstrap admin, and
smoke-test borrower. Native XLM never needs a trustline. Keep identity aliases
or hardware-wallet configuration in the environment; never put secret keys in
the config or deployment manifest.

New branches start with public debt minting paused. While paused,
`BorrowerOperations` accepts an opening only when its authenticated owner is
the branch admin; debt increases on existing troves remain blocked. The
bootstrap trove is intentionally left open and strongly collateralized.
Before public minting is enabled, the bootstrap script re-reads the trove
from `TroveManager`, verifies its exact collateral and annual rate, bounds its
recorded debt by the approved upfront-fee ceiling, and requires a 500% minimum
collateral ratio by default. The verified on-chain values are written to the
manifest, including during interrupted-transaction recovery.
While the branch remains live, `TroveManager` prevents both owner closure and
liquidation from removing the final trove. Owner closure of the final
trove is permitted only after irreversible shutdown; liquidation never
empties the branch.

Every Active or Zombie trove is represented by one TroveNFT whose `u32`
token id equals its trove id. `TroveNFT.owner_of` is the authoritative owner
read. Owner and approved-operator transfers preserve trove economics and
batch membership, but atomically clear the previous owner's individual
interest delegate. Closing or liquidating burns the NFT.

## Reviewed deployment profile

Branch economics and price-feed settings are version-controlled under
[`config/branches/`](../../config/branches/). The default mock-oracle profile is
[`config/branches/testnet-xlm.json`](../../config/branches/testnet-xlm.json).

`deploy.sh` selects the price source from `price_feed.kind`:

| `price_feed.kind` | Contract | Use |
| --- | --- | --- |
| omitted / `mock` / `test_oracle` | `xlm_usd_test_oracle` | Tests requiring deliberate price changes |
| `production_sep40` | `xlm_usd_price_feed` | SEP-40 adapter; independent limits and optional dual-source pricing |

Production SEP-40 profiles must pass
`scripts/testnet/validate-production-price-feed-profile.sh` and are documented in
the [price-feed README](../../contracts/xlm-usd-price-feed/README.md).
For the real feed, set `LUCENT_DEPLOYMENT_PROFILE=config/branches/testnet-xlm-reflector.json`
in the untracked environment file. `smoke-native-xlm.sh` uses live prices;
`journey-suite.sh` assumes the mock oracle for price set/restore and must only
run against a mock deployment. The Reflector profile retains the existing
testnet economics; these are not mainnet risk recommendations.

The mock profile is the deployment input for MCR, CCR, SCR, debt limits, interest
bounds, fee and liquidation parameters, the initial mock price, and its
freshness window. `deploy.sh` validates the profile against the same safety
bounds enforced by the contracts before performing any network action.

The profile contains no account identities or secrets. Identity aliases stay
in the untracked environment file, while immutable resource and precision
limits stay in Rust. The generated manifest records the profile's repository
path, exact SHA-256 hash, and resolved values. Both deployment resume and
schema-10 verification fail if the reviewed profile or its recorded values
drift. Never edit a profile after using it for a reviewed deployment; create a
new profile for a new release instead.

Run `scripts/testnet/validate-profile.sh` before review. CI runs the same
validation and checks every testnet shell script for syntax errors.

The current 110% XLM MCR is a testnet parameter, not a production
risk recommendation. A production profile requires separate XLM volatility,
oracle, liquidity, Stability Pool, and liquidation-capacity analysis.

Borrowers select their own annual interest rate within the profile's minimum
and maximum. Contract and profile validation support borrowing rates up to
250%; this does not raise management-fee, redemption-fee, or yield-split limits.
Both rate bounds remain admin-configurable through the seven-day risk timelock.
Existing testnet profiles and historical deployments retain their recorded bounds.

`minimum_rate_change_period` is the registration floor for batch managers.
Individual delegates use the owner's chosen interval, including zero; owners
changing their own individual rate do not wait for that delegate interval.
`rate_change_cooldown` determines when an early rate change incurs a fee;
`upfront_interest_period` separately determines the fee's interest period.

## Reproducible artifacts

`deploy.sh` requires the reviewed Stellar CLI, Rust, and Cargo versions, builds
with `--locked`, and records those exact versions plus the `Cargo.lock` hash in
manifest schema 14. It always rebuilds before deployment; skipping the build is
not supported. A resumed deployment fails if its commit, dependency lock,
toolchain, configuration, or optimized Wasm hashes differ from the manifest.
Current contract and storage versions remain at 1 until the first mainnet
release; Git commits and Wasm hashes distinguish testnet builds. New manifests
record `source.contract_version_policy: "mainnet-v1"`; historical deployment
versions remain unchanged. After mainnet launch, increment implementation
versions for released upgrades and storage versions only for storage migrations.
Manifest and profile schema versions describe file formats independently of
contract versions; version 1 alone does not establish build compatibility.
Schema-3 through schema-9 manifests remain evidence for older deployments and
cannot be resumed or upgraded with this ABI. Schema 10 consistently exposes
Trove terminology and renames serialized role and TroveManager storage keys,
so it was deployed fresh. The current reviewed deployment is recorded in
`deployments/testnet-xlm.json`; superseded manifests remain under
`deployments/archive/` and must never be resumed.

Schema 14 introduces central protocol administration. New branch components
and the production price feed take `admin_registry` in their constructor and
resolve the current registry admin for governance calls. The controller follows
the registry after its existing one-time binding. This requires a **fresh
deployment**; do not upgrade schema-13 or older components with these artifacts.
Their historical records and read-only verification remain available.

Transfer protocol administration using the registry's `propose_lucent_admin`
then `accept_lucent_admin`, signed by the current and incoming admins respectively.
Acceptance updates governance authority across the components without changing
their registry references. Pending upgrades and risk proposals retain their
original timelocks; the new admin should review or cancel them. The default
branch pause guardian follows the admin, while an explicitly delegated guardian
remains delegated. Transferring governance does not transfer the bootstrap trove,
treasury assets, or external oracle administration. The test oracle's publisher
is a separate test-only role. Verify the final registry bindings before activation.

The TroveNFT collection metadata defaults to `Lucent XLM Trove`,
`LUCENTXLM`, and `https://testnet.lucent.money/troves/xlm/`. Review these
values before deployment because this release does not expose an admin
metadata mutation. Deployment also creates the on-chain `trove_nft_renderer`
and binds it with `set_renderer` after the BranchManager roles are bound
(`set_renderer` rejects a renderer whose BranchManager does not name this
TroveNFT), so `token_uri` returns the rendered card. The base URI is the
fallback for an unbound collection and for any read where the trove lookup or
the renderer fails.

### Mainnet deployment flow

The approved private-launch economics and oracle inputs are in
[`config/branches/mainnet-xlm-reflector-redstone.json`](../../config/branches/mainnet-xlm-reflector-redstone.json).
The mainnet environment template is
[`scripts/mainnet/config.example`](../mainnet/config.example); copy it to the
gitignored `.env.mainnet.local` before adding account details. It records the
500-starUSD bootstrap borrowing amount, fixed 6,828 XLM collateral, 5% annual
rate, 5-starUSD maximum upfront fee and 150% bootstrap verification minimum.
The collateral was approximately $1,000 at the recorded oracle price and is not
automatically repriced. Supply account details and funding; initial Stability
Pool funding is separate. The NFT base URI may be blank or omitted: mainnet
requires a bound on-chain renderer and needs no metadata server. An optional
fallback URL must use HTTPS and end in `/`. Other required inputs must not
silently inherit testnet defaults in a mainnet runner.

The profile uses the existing schema and can be validated offline:

```sh
LUCENT_ENV_FILE= LUCENT_NETWORK=public \
  LUCENT_DEPLOYMENT_PROFILE=config/branches/mainnet-xlm-reflector-redstone.json \
  bash -c 'source scripts/testnet/common.sh; validate_deployment_profile'
```

This validates inputs only. Use the `scripts/mainnet` entrypoints below for
mainnet. They share the deployment engine with this runbook, but require explicit
inputs, pin the public-network passphrase, verify RPC and Horizon identities,
and keep bootstrap separate from public launch. Ordinary invocations of the
`scripts/testnet` entrypoints remain testnet-only. The generated mainnet manifest
is `deployments/mainnet-xlm.json`.
Fresh releases record `release.flow: "deployer-launch-v1"`: the deployer launches
before multisig handover. These runners reject manifests from the earlier
`separate-launch-v1` order; preserve those historical records unchanged.
The earlier `production-xlm-reflector-redstone.json` remains an oracle-only
configuration. Preserve existing testnet profiles and historical manifests.

Supply the required accounts in `.env.mainnet.local`, commit the reviewed code and profile,
fund the three distinct accounts, then run each phase after inspecting its
inputs. Deployer and issuer addresses must match their CLI signer aliases. The
treasury is the final protocol admin, a funded Stellar G-account multisig with
Ed25519 signers: both medium and high thresholds must require multiple signers,
and the combined signer weight must reach the high threshold. No treasury CLI
alias or private key is needed. The scripts pin its public signer policy and
reject changes during this release. A Soroban C-address smart wallet requires a
wallet-specific signing integration and is not supported by this runner.
All phases reject
account, asset-code or metadata changes against the manifest. Deployment checks
account existence and issuer signing/flag constraints before transactions; fund
enough XLM for reserves, deployment fees and the bootstrap collateral. The deploy phase
transfers the starUSD SAC to its controller and permanently disables the issuer's
signers only after checking the controller/registry relationships and asset flags.
`verify.sh` submits no transactions.

```sh
export LUCENT_ENV_FILE=.env.mainnet.local
LUCENT_CONFIRM_MAINNET_DEPLOY=yes LUCENT_CONFIRM_STAR_USD_ISSUER_LOCK=yes \
  scripts/mainnet/deploy.sh
scripts/mainnet/verify.sh
LUCENT_CONFIRM_BRANCH_ACTIVATION=yes scripts/mainnet/activate-branch.sh
LUCENT_CONFIRM_BRANCH_BOOTSTRAP=yes scripts/mainnet/bootstrap-branch.sh
scripts/mainnet/verify.sh
# Inspect the verified initial trove, then enable borrowing with the deployer.
LUCENT_CONFIRM_PUBLIC_LAUNCH=yes scripts/mainnet/launch.sh
scripts/mainnet/verify.sh
# Propose with the deployer, then collect multisig signatures for acceptance.
LUCENT_CONFIRM_ADMIN_HANDOVER=yes scripts/mainnet/handover-admin.sh
scripts/mainnet/verify.sh
```

The treasury trustline, admin acceptance and branch guardian assignment require
external signatures. Launch is signed directly by the deployer.
When signatures are needed, a phase exits **75**, releases its manifest lock,
and writes `<manifest>.signing/<step>.unsigned.xdr` with a JSON review record.
The manifest also pins the full unsigned envelope, network passphrase,
transaction hash and one-hour expiry. Inspect the source, operation, target,
fee and network; collect the signatures in the chosen wallet without submitting
or rebuilding the transaction. For CLI-backed signers, append each signature:

```sh
stellar tx sign --network-passphrase 'Public Global Stellar Network ; September 2015' \
  --sign-with-key FIRST_SIGNER unsigned.xdr > first-signed.xdr
stellar tx sign --network-passphrase 'Public Global Stellar Network ; September 2015' \
  --sign-with-key SECOND_SIGNER first-signed.xdr > signed.xdr
# Repeat the original phase and its confirmations, adding:
# LUCENT_SIGNED_TRANSACTION_FILE=/absolute/path/to/signed.xdr
```

Use enough distinct signers to meet the pinned policy; two signatures alone are
not sufficient for a higher threshold. The runner rejects any changed transaction
body, stale source sequence or expired request. Stellar validates the actual
signatures and weights. For an expired request, rerun the phase with
`LUCENT_REFRESH_SIGNING_REQUEST=yes` and no signed file, then sign the new request.
Refresh preserves the earlier request in `signing_history` and requires the old
envelope to have expired or its sequence to have been consumed, with no
successful/unresolved submission. An unresolved
launch intent still requires explicit inspection; never clear it just to retry.
Preserve the manifest and signing directory with the deployment record. Their
contents are transaction records, not private keys.

`handover-admin.sh` requires completed and recorded deployer launch. It records the deployer
proposal, obtains multisig acceptance, assigns the planned branch guardian, and
verifies all 13 admin getters, planned guardians, seven-day upgrade delays and empty
upgrade queues. It can recover after successful transactions without repeating them. `accounts.admin` remains
the original deployer and bootstrap NFT owner/TTL payer; `governance.current_admin`
records the current protocol authority. The handover changes governance, not NFT
or token ownership. Borrowing is available while handover signatures are collected;
the deployer remains admin until acceptance. Public activity may change trove counts
or the initial position, so handover verifies release configuration rather than
reapplying the pre-launch bootstrap snapshot. It also works after an emergency
pause and never changes the pause state. After acceptance, the former deployer
cannot unpause. Handover does not modify the treasury's account signers.
`LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS` and
`LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS` configure the existing singular roles.
Each accepts one funded G-account; blank follows the admin. The registry guardian
can pause any registered branch through `pause_branch_minting`; the branch guardian
can pause this XLM branch through `pause_minting_debt`. Neither can unpause, change
risk parameters, upgrade, or reassign guardians. The admin retains those powers.

The distinct registry guardian is set during deployment. The branch guardian is
set by the multisig **after acceptance**, with another exported XDR named
`branch_guardian.unsigned.xdr`. Sign it and rerun `handover-admin.sh`; exit 75 means
another signature request is pending. This ordering matters when retaining the
deployer: setting it while it is still admin makes the existing contract follow
future admins instead. Handover is complete only after the assignment is verified.
Both roles are pinned in the manifest; verification rejects later drift. Record
intentional post-launch guardian changes separately in the operating record.

The Stability Pool has no delay getter; its shared seven-day delay is covered by
the exact Wasm comparison and the contract governance integration tests.

Activation includes the proposal and uses the existing initial-XLM exemption.
Bootstrap creates and verifies trove 1, completes bootstrap, and **leaves minting
paused**. `launch.sh` checks the bootstrap, maximum TTL and deployer authority,
then enables borrowing before admin handover. The approved bootstrap inputs are
recorded before transactions; changing them requires a separately reviewed plan.
Re-running a phase reads back completed one-time bindings and the initial trove
rather than creating replacements. Keep the manifest: it also records the source
commit, toolchain, profile hash, optimized Wasm hashes, and deployment salts.

Deployment and bootstrap finish by paying for the current network maximum TTL.
The payer is the admin/deployer. Coverage includes all 14 Lucent instances and
Wasms, the starUSD SAC and reused native-XLM SAC instances, then the bootstrap
trove, sorted node, NFT ownership/balance and existing protocol SAC balances.
Initial scale-zero Stability Pool accumulators are included when present.
Classic account balances/trustlines have no Soroban TTL; external oracle entries
remain provider-maintained. Later user state still needs ongoing TTL maintenance.
The helper reads `max_entry_ttl` from RPC and uses an extension offset of
`max_entry_ttl - 1` because the protocol counts the current ledger. On 2026-11-12
the maximum was 3,110,400 ledgers, approximately 180 days at five-second ledgers.
The manifest's `ttl.deploy` and `ttl.bootstrap` records contain the planned
live-until target, covered ledger keys and verified expiry values. Plans are
saved before paid extensions; retries check actual expiry first and skip entries
already covering the recorded target. `verify.sh` checks coverage without paying,
and launch requires completed bootstrap coverage. Rerunning a completed phase
does not continually move its target forward. A changed network maximum creates
a new plan while preserving the earlier proof in `ttl_history`.

Launch records the deployer, exact unsigned envelope and transaction hash before
signing/submitting. If launch submitted successfully but stopped before recording completion, rerun
it to verify and record the already-enabled state. Recovery allows public trove
activity since the successful launch and never submits another unpause. If an earlier launch intent
exists and borrowing is paused, the script stops: inspect the transaction and any
emergency pause before explicitly clearing that unresolved intent. A recorded
launch is never reused to undo an emergency pause. Concurrent writing phases
are prevented by `<manifest>.lock`; after a killed process, check the recorded
PID before removing a stale lock directory.

For disposable local rehearsals, use these same entrypoints with `--rehearsal`,
`LUCENT_NETWORK=local`, loopback RPC/Horizon URLs, and an isolated manifest and
CLI configuration. A local profile can use the test oracle while preserving
the approved risk parameters. This mode permits uncommitted rehearsal builds;
mainnet does not. Local signing/custody evidence and mainnet oracle snapshot
evidence are complementary; neither alone proves release readiness.

`bash scripts/test-mainnet-deployment.sh` automates the disposable local flow,
including process interruptions immediately after successful transactions. It
uses a pinned protocol-28 Quickstart image with testnet resource limits, creates
isolated keys and a real 2-of-3 treasury under `.local/`, and removes only its own container on exit. It
checks bootstrap stays paused, the deployer launches before handover, interrupted launch
recovers after another borrower opens a trove, and handover succeeds after public
activity while preserving a guardian pause. Launch recovery preserves emergency
pauses before and after launch is recorded. Its logs and manifest remain in the printed evidence
directory. The rehearsal also interrupts paid TTL extensions after success and
checks that resuming and repeating bootstrap do not duplicate completed work.
It also proves single-signer rejection on the actual ledger, recovery after
proposal and acceptance, former-admin rejection, and preserved bootstrap NFT ownership.
`python3 scripts/mainnet/test_flow.py`,
`PYTHONDONTWRITEBYTECODE=1 python3 scripts/mainnet/test_ttl.py` and
`PYTHONDONTWRITEBYTECODE=1 python3 scripts/mainnet/test_multisig.py` run the offline
guard/recovery tests. No deployment rehearsal sends transactions to mainnet or testnet.

For a combined rehearsal with fresh provider state, run
`bash scripts/test-mainnet-deployment.sh --mainnet-oracles`. This requires Docker,
the reviewed Rust/Stellar toolchain, Node.js 24+, and the locked Stellar JS SDK
installed by `npm ci --prefix frontend` (no frontend build or deployment).
It pins a protocol-29 Core image, captures and verifies all 15 upgradeable
mainnet resource settings, and executes the same signed deployment/recovery flow
with the approved economics and production dual-oracle adapter. Mainnet RPC
access is read-only; all transactions use disposable loopback accounts.

This is a scoped oracle-state fork, not a complete mainnet clone. It copies the
three providers' quote/metadata read footprints, remaps their addresses and native
XLM identity, and verifies every copied storage entry and ten API responses.
RedStone embeds its feed address in Wasm: the local copy relocates that fixed-size
literal, recording offsets and original/imported hashes. A separate fresh snapshot
test runs the unmodified provider Wasms at their original mainnet addresses.
Prices and timestamps are unchanged; publishers are not running, so Reflector
eventually expires and the configured secondary fallback is exercised. Fresh local
TTLs and different global state size mean rehearsal rent fees are not mainnet quotes.
The evidence directory contains both settings captures, provider snapshots and
import proofs, the original-provider test, phase logs, and deployment manifest.
Keep its disposable key directory private. Protocol changes, stale/inconsistent
captures or missing settings fail the rehearsal rather than relaxing checks.

Each trove NFT represents ownership of its corresponding loan position.
Its collection name and symbol are display labels. With the renderer bound,
`token_uri` returns `data:application/json;base64,…` built on-chain from the
trove's live state, with the SVG card inline; no metadata host is needed.
Without a renderer it appends the decimal trove ID to the collection base URI
(for example, a base ending in `/troves/xlm/` produces `/troves/xlm/1`), so
keep a trailing slash; the same URI is served if the trove lookup or the
renderer fails. Authoritative ownership, debt, and collateral remain in
the contracts. A deployment recorded before the renderer needs the timelocked
TroveNFT, TroveManager (batched troves report their batch rate from
`latest_trove`) and BranchManager (`trove_nft` view) upgrades, a renderer
deployed with `--branch-manager`, and an admin `set_renderer` call; record the
renderer as `.contracts.trove_nft_renderer` so `verify.sh` checks the binding.

The currently reviewed build toolchain is Stellar CLI 27.0.0, Rust 1.95.0, and
Cargo 1.95.0. Changing any of them requires a new artifact review. Structured
Soroban arguments convert `i128` values to decimal strings only at the CLI
boundary; manifest risk parameters remain numeric for readable review.

## Run

Copy `config.example` to an untracked location and edit the identity aliases:

```sh
export LUCENT_ENV_FILE=/absolute/path/to/lucent-testnet.env

LUCENT_CONFIRM_STAR_USD_ISSUER_LOCK=yes scripts/testnet/deploy.sh
scripts/testnet/verify.sh

LUCENT_CONFIRM_BRANCH_PROPOSAL=yes scripts/testnet/propose-branch.sh

# Initial XLM is immediately executable. Later collateral must wait until its
# pending_branch.executable_at timestamp.
LUCENT_CONFIRM_BRANCH_ACTIVATION=yes scripts/testnet/activate-branch.sh

LUCENT_CONFIRM_BRANCH_BOOTSTRAP=yes scripts/testnet/bootstrap-branch.sh

export LUCENT_BORROWER_SOURCE=lucent-borrower
scripts/testnet/smoke-native-xlm.sh

# Full reversible core matrix (requires journey A/B/C identities in env).
scripts/testnet/journey-suite.sh
```

After a successful run the manifest records
`.steps.public_testnet_journeys = true` and
`.journeys.public_testnet.final_state`. Re-running is a no-op until those
steps are cleared for a deliberate replay.

## Emergency and upgrade rehearsals

Before an on-network upgrade, record the reviewed Wasm hash, propose it as the
current admin, and wait the full seven-day timelock. Execute that exact hash,
verify the contract address and storage, then run `verify.sh` and the applicable
journeys. Rehearse admin cancellation before execution as well.

The default emergency rehearsal pauses and unpauses minting. Irreversible
shutdown requires a disposable deployment and a separate `LUCENT_MANIFEST`;
archive it afterward and never resume it for product traffic.

```sh
# Real Wasm + unit upgrade matrix (local / CI-adjacent)
scripts/rehearse-upgrades.sh

# Reversible mint-pause incident path on the reviewed testnet deployment
LUCENT_CONFIRM_EMERGENCY_PAUSE=yes scripts/testnet/emergency-rehearsal.sh

# Irreversible shutdown — disposable deployment only
LUCENT_CONFIRM_IRREVERSIBLE_SHUTDOWN=yes \
  scripts/testnet/emergency-rehearsal.sh --irreversible
```

`LUCENT_DEPLOYMENT_PROFILE` defaults to
`config/branches/testnet-xlm.json`. It must resolve to a version-controlled
file inside this repository. Economic parameters are intentionally not
overridable through `.env`.

`deploy.sh` rejects a dirty worktree by default. `LUCENT_ALLOW_DIRTY=1` exists
only for deliberate local testnet experiments; reviewed rehearsals should use
a committed source tree. The generated manifest contains addresses and Wasm
hashes but no credentials. Commit a successful reviewed manifest separately
if the team wants it to become release evidence.

`LUCENT_CONFIRM_STAR_USD_ISSUER_LOCK=yes` acknowledges an irreversible account
operation. Before submitting it, the script verifies that the controller owns
the SAC, the asset has no privileged holder-control flags, and the issuer has
only its master signer. On completion, both `deploy.sh` and `verify.sh` require
the issuer to have zero active signers.

If branch activation succeeds but the script is interrupted before recording
its step, `activate-branch.sh` recovers automatically only after matching the
exact active branch, registry index, and consumed initial-collateral exemption
against the reviewed manifest. Other interrupted set-once binding or authority
transactions still require explicit chain inspection; never repeat them
blindly.
