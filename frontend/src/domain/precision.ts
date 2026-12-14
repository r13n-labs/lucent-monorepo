/** starUSD and native XLM use 7 decimal places. 1 starUSD = 10_000_000 base units. */
export const TOKEN_DECIMALS = 7;
export const TOKEN_UNIT = 10_000_000n;

/** Interest, ratio, and price feed price scale (1e14). Separate from token precision. */
export const RATE_DECIMALS = 14;
export const RATE_SCALE = 100_000_000_000_000n;
export const PRICE_SCALE = RATE_SCALE;

export const ONE_YEAR_SECONDS = 365n * 24n * 60n * 60n;

/** Stellar protocol base reserve (0.5 XLM) in native stroops. */
export const STELLAR_BASE_RESERVE = 5_000_000n;

/** Extra native XLM held back for fees on top of the account minimum. */
export const FEE_BUFFER = 1_000_000n;
