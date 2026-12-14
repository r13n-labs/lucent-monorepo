# Lucent frontend

First-scaffold web app for the Lucent XLM branch. It uses the same local
Quickstart deployment as the E2E package. It does not deploy contracts.

## Stack

Vite + React + TypeScript, official Tailwind Vite plugin, stock shadcn/ui on
Base UI (`--base base`). Class names are merged with [`cn`](https://github.com/shadcn-ui/cn)
instead of `clsx` and `tailwind-merge`.

Use the existing dark theme, Geist font, semantic tokens, and stock shadcn/Base UI
controls. Keep Lucent-specific tokens and reusable compositions in
`src/styles/lucent-brand.css`; respect reduced motion and preserve keyboard
accessibility. User-facing positions are called vaults; contract records are troves.

## First local startup

Prerequisites remain those documented by `e2e/README.md`: Docker Compose,
Stellar CLI 27.0.0, the repository Rust toolchain and Wasm target, Node 20+,
`jq`, and `curl`.

From the repository root:

```sh
# 1. Start the same standalone network used by E2E.
docker compose -f e2e/docker-compose.yml up -d

# 2. Wait for Horizon and Stellar RPC.
e2e/scripts/wait-for-rpc.sh

# 3. Build optimized Wasm, deploy the complete graph, open the bootstrap
#    Trove, complete bootstrap, and enable public debt minting.
e2e/scripts/bootstrap-local.sh

# 4. Generate contract bindings from those optimized artifacts when required.
cd e2e
npm ci
npm run bindings
cd ../frontend

# 5. Create browser-safe config and start Vite.
npm ci
npm run config:local
npm run dev:local
```

Do not run the Vitest journeys merely to start the UI. They mutate the same
deployment.

`config:local` reads `e2e/.local/deployment.json` in Node and writes a
gitignored browser-safe file under `src/config/generated/`. The browser never
loads the raw E2E manifest. Secrets and the `accounts` object are excluded.

## Scripts

| Script | Responsibility |
| --- | --- |
| `npm run config:local` | Validate and sanitize `../e2e/.local/deployment.json` |
| `npm run bindings` | Copy/generate contract clients from the same optimized Wasm used by E2E |
| `npm run dev:local` | Require valid local config, then start Vite |
| `npm run typecheck` | Type-check the application |
| `npm run build` | Production-shaped build without local secrets |
| `npm run config:testnet` | Regenerate the committed testnet config from `deployments/testnet-xlm.json` |
| `npm run config:mainnet` | Regenerate the committed mainnet config from `deployments/mainnet-xlm.json` |
| `npm run build:app` | Production build for `app.starusd.xyz` (mainnet and testnet, local config parked); fails if a bound indexer does not serve the pinned fingerprint |
| `npm run deploy:app` | Build and deploy the `starusd-app` Cloudflare Worker with `cf` (`cloudflare.config.ts`) |
| `npm run test` | Unit tests for sanitizer, integer math, lifecycle, and the transaction machine |

## Networks

A production build ships Mainnet and Testnet; Mainnet is the default. Each is
backed by a committed file in `src/config/generated/`, regenerated from its
manifest: `testnet-deployment.json` from `deployments/testnet-xlm.json` by
`npm run config:testnet`, and `mainnet-deployment.json` from
`deployments/mainnet-xlm.json` by `npm run config:mainnet`. Mainnet must use
the production price feed; its sanitizer rejects a test oracle. Mainnet has no
Friendbot.

To bind or change a network's indexer, regenerate with the subgraph's address
book; the sync checks that it describes the same contracts. Later runs without
these variables carry the binding forward:

```sh
LUCENT_INDEXER_URL=https://aws1.r13n.dev/lucent-subgraph-mainnet \
LUCENT_INDEXER_ADDRESS_BOOK=../subgraph/src/config/generated/addresses.json \
  npm run config:mainnet
```

Local is a development-only affordance. `src/config/load-config.ts` gates it
behind `import.meta.env.DEV`, so a production bundle ships neither the local
config nor a switcher entry for it, and a `"local"` value left in
`localStorage` by a dev build is ignored. The topbar switcher lists Mainnet and
Testnet (plus Local in dev) and persists the choice in `localStorage`
(`lucent.network`).

Run `npm run dev:local` for the local branch, `npm run dev` for testnet. A
browser wallet has its own network setting independent of this switcher —
switch it too, using the values the "Wrong network" alert shows.

Both public syncs also write the address list served at
`/deployments/<network>.json`. A bound indexer must answer with the pinned
fingerprint or the sync (and so the build) fails; set
`LUCENT_SKIP_INDEXER_CHECK=1` only to build while an indexer is being
redeployed. The fingerprint covers the indexer start ledger, so any re-index
needs a rebind (the command above).

Mainnet behaviour: a confirmation before switching in, no
faucet (users send XLM), and no network switch while a transaction is signing
or submitting. When the indexer is unavailable or behind, vaults are found by
reading the contracts directly (`src/adapters/chain-discovery.ts`, up to 2,000
vaults); past that, only vaults remembered in the browser are shown, with a
warning.

## Wallet

Configure the browser wallet for the standalone network passphrase and local
RPC. Import a disposable E2E borrower key only into a dedicated local profile.
Never paste secrets into this app.

A missing local `starUSD` trustline is detected in the UI. Use **Enable starUSD**
before opening a vault.

### Agent mode (local only)

`npm run dev:local` shows **Agent mode (local)** next to Connect wallet. It
creates an in-memory session keypair, funds it through local Friendbot, and
signs in the tab so an automated agent can operate the UI without a browser
wallet. The secret is not written to disk, local storage, or the production
build. Production `npm run build` omits this path. Do not use agent mode with
real funds.
