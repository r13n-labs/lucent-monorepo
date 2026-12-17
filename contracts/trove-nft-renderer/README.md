# TroveNFT renderer

On-chain metadata for Lucent trove NFTs, in the role of Ebisu's `MetadataNFT`.
`TroveNFT.token_uri(id)` passes the token's owner and `latest_trove` state to
this contract, which reads the branch price and risk limits and returns the
whole document, the same layout Ebisu returns:

```text
data:application/json;base64,{"name","description","image","attributes"}
image: data:image/svg+xml;base64,<card>
```

Nothing is stored per token and nothing is fetched off-chain. Minting and
transfers cost the same as without a renderer; the card is rebuilt from live
state on every read.

## Card

- The landing-page sunrise over a planet, with the sun always at the centre,
  then collateral, debt, interest rate
  and the shortened owner address. A batched trove shows its batch's rate:
  TroveManager's `latest_trove` reports the effective rate, as the app
  displays it.
- The sky follows the app's risk bands: a golden sunrise when safe, amber below
  CCR (or below minimum debt), a red sun at the horizon below 110% of MCR.
- The network and trove id seed the stars, aurora, clouds, cities and meteor,
  so each trove has its own sky.
- The collateral ratio uses the price feed's `price`, falling back to
  `last_good_price`; without either it is left off the card.
- Only Active and Zombie troves render. Closing or liquidating burns the NFT.

Soroban Wasm has no floating point, so the art uses Q48 fixed point. The
golden test pins the SHA-256 of ten cards; regenerate it only for an
intended, reviewed change to the art.

## SVG only

The card is SVG elements only: no embedded fonts, images or data URIs.

- Text uses one font stack: Geist where the viewer has it installed,
  otherwise the platform UI font (`ui-sans-serif`, `system-ui`, Segoe UI,
  Helvetica, Arial). Letterforms can differ slightly between wallets.
- The Lucent mark is a rounded four-point star drawn as paths: a bright rim
  around a darker glass core with a specular streak.
- Stars and city lights are round-capped zero-length strokes. Dots sharing a
  colour, size (three steps) and opacity (steps of 0.15) form one `<path>` of
  relative moves, so about 700 dots become about 20 elements.
- Aurora curtains, filaments and clouds take their fill and blur from a
  parent `<g>`.

## Cost

Measured against mainnet limits and fees (Protocol 29):

- A `token_uri` read through TroveNFT uses about 50–53M of the 400M
  instruction limit and under 8 MB of memory, and returns about 48 KB (the
  SVG itself is about 27 KB). Wallets and marketplaces read it by simulation,
  which is free.
- The result exceeds the 16 KiB transaction return cap, so `token_uri` is for
  off-chain reads; another contract cannot call it in a transaction.
- The optimized Wasm is about 48 KB. The crate builds with `opt-level = "s"`
  (see the workspace `Cargo.toml`): Soroban meters 67 fuel per Wasm call, and
  `"z"` would make each read about 3.5 times more expensive.
- Code rent is below TroveManager's.

## Operations

- Deploy with `--branch-manager <branch>`, then, once the BranchManager roles
  are bound, call TroveNFT `set_renderer` as the admin. The deployment scripts
  do both and `verify.sh` checks them.
- The renderer has no admin and no state beyond its branch manager. To change
  the card, deploy a new renderer and call `set_renderer` again.
- Keep the instance and code alive like every other contract (`extend_ttl`,
  `scripts/mainnet/ttl.py`). If the renderer is unavailable, metadata reads
  can fail until it is restored. Clients can show a placeholder meanwhile.

## Verification

```sh
cargo test -p trove-nft-renderer
cargo test -p trove-nft
stellar contract build --optimize --locked --out-dir target/ci-wasm
LUCENT_WASM_DIR=$PWD/target/ci-wasm cargo test --manifest-path tools/mainnet-fork-tests/Cargo.toml
```
