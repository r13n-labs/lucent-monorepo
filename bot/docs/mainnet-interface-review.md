# Mainnet interface review (source commit 7c2dfe8)

Reviewed 2026-11-23 for the owner approval of the keeper bots on the Lucent mainnet deployment
(`deployments/mainnet-xlm.json`, schema 14, `contract_version_policy: "mainnet-v1"`).

Method:

1. The bots' own bindings were generated from commit `a326aa49` (`src/shared/stellar/generated`).
   Their embedded contract specs were compared entry by entry with the contract specs embedded in
   the 14 mainnet Wasm artifacts, fetched read-only from the chain. All 14 on-chain Wasm hashes
   equal the manifest. This is the authoritative ABI comparison.
2. Behaviour was reviewed with `git diff a326aa49 7c2dfe8 -- contracts/` and
   `git diff 5af12d1a 7c2dfe8 -- contracts/` (the redemption bot's reviewed testnet commit). All
   three commits exist in the repository. `Cargo.lock` and the deployment profile at `7c2dfe8`
   hash to the values recorded in the manifest. The manifest records `dirty: true`; the contract
   sources and `Cargo.lock` on `main` are identical to `7c2dfe8`, but Wasm reproducibility from
   source was not re-verified.
3. Each keeper was run read-only against mainnet (see the pull request for the output).

## Why `version()` is 1

The mainnet build deliberately restarted every counter: commits `de5b7d5` ("reset versions for
first mainnet release") and `06ee30e` ("establish version 1 mainnet baseline") set
`CONTRACT_VERSION = 1` and `STORAGE_VERSION = 1` everywhere. The legacy numbers (BranchManager 12,
TroveManager 6, SortedTroves 3, registry 9 or 11) are not comparable with mainnet. Version numbers
therefore identify a build only together with the exact source commit and Wasm hash, which is how
the supported lists key them (`contractProfile` in `src/shared/stellar/supported-contracts.ts`).

## Functions, events and types the bots use

"Unchanged" means an identical spec entry. Legacy is `a326aa49`; `5af12d1a` is the Reflector testnet
commit the redemption bot already supported.

| Contract | Item | Used by | Mainnet vs legacy | Bot handling |
| --- | --- | --- | --- | --- |
| BranchManager | `version`, `risk_parameters`, `shutdown_time`, `bootstrapping`, `minting_debt_allowed`, `pause_guardian` | liquidation | unchanged | legacy bindings |
| BranchManager | `batch_liquidate_troves(liquidator, trove_ids)` | liquidation | signature and `LiquidationTotals` unchanged; the price now comes from the feed's `fetch_price`, which can commit a price-feed-failure shutdown inside the call | legacy args/result; see `fetch_price` |
| BranchManager | `shutdown_price` | liquidation | signature unchanged; now calls `fetch_price` internally | unchanged |
| BranchManager | `roles()` | liquidation, redemption (role verification) | CHANGED: field `price_oracle` renamed `price_feed` | reviewed ABI client from the pinned Wasm hash; `normalizeBranchManagerRoles` maps it back |
| BranchManager | `redemption_state()` | redemption | CHANGED: `RedemptionBranchState` gains `new_shutdown: bool`; `price` is the fetched price, `0` only after shutdown | reviewed ABI client (same mechanism already used for `5af12d1a`) |
| BranchManager | `redemption_price()` | redemption | signature unchanged; now `fetch_redemption_price` (high of two agreeing sources, low when diverged) | unchanged; the reader's `redemption_price >= price` check holds |
| BranchManager | `fetch_price()` -> `PriceFetch { new_failure, price }` | liquidation | NEW, permissionless | used on mainnet instead of the feed's `price()`; `new_failure` raises an error instead of using a frozen price |
| BranchManager | `price_feed()`, `admin_registry()`, `shutdown_from_price_feed_failure` | none | NEW | not used |
| BranchManager | `shutdown_from_oracle_failure`, `OracleFailureShutdown` event | none | REMOVED (renamed `price_feed` equivalents) | the event classifier already maps `oracle`/`oracle_failure` and `price_feed`/`price_feed_failure` |
| BranchManager | `Error` enum | error decoding | codes 15 and 27 renamed (`InvalidPriceFeedPrice`, `UnauthorizedPriceFeed`); 32 `InvalidAdminRegistry` added; all other codes identical (`NothingToLiquidate` stays 23) | names only; a live simulation decoded `NothingToLiquidate (#23)` |
| TroveManager | `version`, `active_count`, `last_zombie_trove`, `latest_trove`, `extend_trove_ttl`, `extend_batch_ttl` | liquidation, redemption, TTL | unchanged | legacy bindings |
| TroveManager | constructor, `admin`, `Error` | none | constructor takes `admin_registry`; `admin_registry()` added; `Error::InvalidAdminRegistry` added; annual interest-rate ceiling raised from 100% to 250% | no bot code depends on these |
| SortedTroves | `version`, `head`, `next`, `size`, `extend_ttl`, `extend_node_ttl` | liquidation, redemption, TTL | unchanged | legacy bindings |
| SortedTroves | constructor, `Error` | none | `admin_registry`; `Error::InvalidAdminRegistry = 17` added | none |
| CollateralRegistry | `version`, `star_usd`, `get_tokens`, `base_rate`, `decayed_base_rate`, `get_branch`, `is_branch_active`, `preview_branch_redemption_rate` | redemption | unchanged | legacy bindings |
| CollateralRegistry | `redeem_collateral(redeemer, amount, maximum_fee, max_iterations)` | redemption | signature and `RegistryRedemptionResult` unchanged; the `max_iterations` cap is gone (`0` means no cap) and ordinary redemption now checks the fee for shut-down branches and returns a zero result when a branch reports `new_shutdown` | unchanged; the bot sends finite counts and halves on resource errors |
| CollateralRegistry | `redemption_iteration_limit()` | redemption | value changes to `u32::MAX` (was `1`) | the bot already treats it as an encoding range, not a cap |
| CollateralRegistry | `CoreComponents`, `RedemptionBranchState`, `GovernanceError`, `PriceFetch`, `PoolTotals` | none | `price_oracle` -> `price_feed`; `new_shutdown` added; new types | none |
| Price feed | `version`, `max_age`, `last_good_price`, `asset`, `quote`, `decimals`, `extend_ttl` | liquidation | signatures unchanged | `version()` only on mainnet |
| Price feed | `price()` | liquidation (legacy path) | signature unchanged, behaviour CHANGED: never errors on staleness; with no fresh source it commits terminal failure and returns last-good | not used on mainnet; replaced by `BranchManager::fetch_price` |
| Price feed | `secondary`, `max_deviation`, `source_max_age`, `OracleConfig`, `OracleInitialized` | none | REMOVED | none |
| Price feed | `quote_prices`, `fetch_price(operator)`, `fetch_redemption_price(operator)`, `is_terminal`, `bind_branch`, `branch_manager`, `source_policy`, `admin_registry`, `OracleSource` gains `max_age` and `query_asset`, events `price_feed/*` | none | NEW or CHANGED | not used |
| StabilityPool | `total_deposits` | liquidation | unchanged (raw simulation) | unchanged |
| StabilityPool | `extend_depositor_ttl(account)` | TTL user renewal builder | present on mainnet (absent at `a326aa49`) | mainnet layout enables it |
| CollateralSurplusPool | `extend_claim_ttl(account)` | TTL user renewal builder | unchanged | unchanged |

## Storage layouts the TTL bot enumerates

Persistent key names and shapes are identical at `a326aa49`, `5af12d1a` and `7c2dfe8`:
TroveManager `Trove(u32)`, `Batch(Address)`, `BatchMembers(Address)`; BorrowerOperations
`Delegate(u32)`, `BatchManager(Address)`; SortedTroves `Node(u32)`; StabilityPool `CollateralSum(u64)`,
`YieldSum(u64)`, `Deposit(Address)`; CollateralSurplusPool `Claimable(Address)`; TroveNft `Owner(u32)`,
`Balance(Address)`. Instance keys the inventory reader consumes (`StorageVersion`, `ActiveCount`,
`LastZombieTrove`, `CurrentScale`, `Size`, `Head`) are unchanged.

Differences that do not affect the TTL bot: the `Admin` instance key is gone from every contract
(the admin now comes from the admin registry), and TroveNft gains a `Renderer` instance key.
Storage versions are all `1` (legacy: BorrowerOperations 2, SortedTroves 2, TroveManager 3), so the
bot carries a separate persistent-layout record per source commit. The mainnet record was confirmed
live: with a reviewed seed the persistent audit reports `persistentCoverage: complete` and the
trove, sorted-node and NFT owner/balance keys of trove 1 are all present and healthy.

## Events the bots parse

Topic roots and actions the classifiers match are unchanged except the price-feed rename
(`oracle`/`oracle_failure` -> `price_feed`/`price_feed_failure`), which the liquidation event source
already normalised. TTL discovers actors from `interest/batch_manager|batch_parameters`,
`stability_pool/deposit|collateral_claimed` and `surplus/accounted|claimed`; those topics are
unchanged.

## Residual risks

- The frozen-price behaviour above is the main semantic change for liquidation: the keeper refuses
  to act on a feed that reports `new_failure` and relies on the committed shutdown price afterwards.
- A `dirty: true` manifest and non-reproduced Wasm builds remain a release-evidence item.
- No liquidation, redemption or TTL transaction has been signed or submitted on mainnet; only
  simulations were run (see `mainnet-relaxed-rules.md`).
