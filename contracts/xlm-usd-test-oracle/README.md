# XLM/USD Test Oracle

`XlmUsdTestOracle` is an admin-controlled price source for deterministic Lucent
development, integration tests, and testnet rehearsals.

> **Never configure this contract as a production oracle.** Its administrator
> can choose the reported price. Production XLM/USD adapters will implement the
> same shared read interface but derive prices from independently secured
> sources.

## Behavior

- The constructor atomically stores the admin, XLM SAC, initial price, and
  maximum accepted price age.
- Only the stored admin may call `set_price`.
- Every update uses the current ledger timestamp and publishes a typed event.
- `price()` fails with `StalePrice` after the configured age.
- `last_good_price()` returns the stored observation even when stale and is intended
  only for inspection and controlled tests.
- `extend_ttl()` provides explicit, permissionless instance-storage
  maintenance.

The constructor accepts only a Stellar Asset Contract address for `xlm_sac`.
Soroban unit tests use a generic SAC as a type-compatible stand-in; a testnet
deployment must additionally verify that the configured address is the
network's native XLM SAC.

## Precision and bounds

Oracle precision is independent from token precision:

```text
PRICE_DECIMALS = 14
PRICE_SCALE    = 100_000_000_000_000
```

The stored value is USD per whole XLM. For example, `$0.25/XLM` is:

```text
25_000_000_000_000
```

Prices must be positive and no greater than `$1,000,000/XLM`. `max_age` is
measured in seconds and must be between one second and 30 days. Consumers must
still use checked multiplication and document their rounding direction when
converting XLM stroops into `starUSD` base units.

## Shared interface

The shared `PriceFeedClient` exposes:

- `asset()` — configured XLM SAC address
- `quote()` — `USD`
- `decimals()` — normalized price precision
- `max_age()` — staleness threshold
- `price()` — fresh `PriceData` or a contract error
- `last_good_price()` — raw stored `PriceData`

`PriceData` contains `price: i128` and `updated_at: u64`. Future production
adapters must satisfy this interface so borrower operations do not depend on a
specific oracle provider.

## Soroban differences from Ebisu's test feed

Ebisu's test feed has an unrestricted setter and no staleness enforcement.
Lucent keeps deterministic manual pricing but adds explicit authorization,
constructor configuration, typed data and events, fixed bounds, ledger-time
staleness, and TTL maintenance.

## Verification

From the workspace root:

```sh
cargo test -p xlm-usd-test-oracle
cargo test
```

The focused suite covers constructor validation and authorization, shared-
interface compatibility, price bounds, typed events, exact staleness behavior,
fail-closed timestamp overflow, real nested contract-admin authorization, and
TTL restoration.
