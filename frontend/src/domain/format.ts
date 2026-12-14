import { RATE_SCALE, TOKEN_DECIMALS } from "./precision.ts";

/** Human display precision for starUSD amounts. */
export const STAR_USD_DISPLAY_DECIMALS = 2;

/** Max fractional digits when formatting RATE_SCALE values as percents. */
export const PERCENT_DISPLAY_DECIMALS = 2;

export function parseI128(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`unsafe number for i128: ${value}`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    return BigInt(value);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("value" in record) {
      return parseI128(record.value);
    }
    if ("Ok" in record) {
      return parseI128(record.Ok);
    }
  }
  throw new Error(`cannot parse i128 from ${typeof value}: ${String(value)}`);
}

export function parseFixed(input: string, decimals: number): bigint {
  const trimmed = input.trim();
  if (trimmed === "" || trimmed === ".") {
    throw new Error("amount is empty");
  }
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`invalid amount: ${input}`);
  }
  const negative = trimmed.startsWith("-");
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [wholeRaw, fracRaw = ""] = unsigned.split(".");
  if (fracRaw.length > decimals) {
    throw new Error(`too many decimal places (max ${decimals})`);
  }
  const whole = BigInt(wholeRaw === "" ? "0" : wholeRaw);
  const fracPadded = (fracRaw + "0".repeat(decimals)).slice(0, decimals);
  const frac = fracPadded === "" ? 0n : BigInt(fracPadded);
  const scale = 10n ** BigInt(decimals);
  const value = whole * scale + frac;
  return negative ? -value : value;
}

export function parseToken(input: string): bigint {
  return parseFixed(input, TOKEN_DECIMALS);
}

/**
 * Format a fixed-point bigint.
 * When `displayDecimals` < `decimals`, the value is rounded half-up to that many
 * fractional digits for human display.
 */
export function formatFixed(
  value: bigint,
  decimals: number,
  displayDecimals: number = decimals,
  options?: { trimTrailingZeros?: boolean },
): string {
  if (displayDecimals < 0 || displayDecimals > decimals) {
    throw new Error(
      `displayDecimals (${displayDecimals}) must be between 0 and decimals (${decimals})`,
    );
  }
  const trimTrailingZeros = options?.trimTrailingZeros ?? true;
  const negative = value < 0n;
  let abs = negative ? -value : value;

  if (displayDecimals < decimals) {
    const factor = 10n ** BigInt(decimals - displayDecimals);
    abs = (abs + factor / 2n) / factor;
  }

  const scale = 10n ** BigInt(displayDecimals);
  const whole = displayDecimals === 0 ? abs : abs / scale;
  const frac = displayDecimals === 0 ? 0n : abs % scale;
  let fracStr = frac.toString().padStart(displayDecimals, "0");
  if (trimTrailingZeros) {
    fracStr = fracStr.replace(/0+$/, "");
  }
  const body =
    displayDecimals === 0 || fracStr === ""
      ? whole.toString(10)
      : `${whole.toString(10)}.${fracStr}`;
  return negative ? `-${body}` : body;
}

/** Format native XLM (or other 7-decimal tokens) with full precision, trailing zeros trimmed. */
export function formatToken(value: bigint): string {
  return formatFixed(value, TOKEN_DECIMALS);
}

/** Format starUSD for humans: always two decimal places. */
export function formatStarUsd(value: bigint): string {
  return formatFixed(value, TOKEN_DECIMALS, STAR_USD_DISPLAY_DECIMALS, {
    trimTrailingZeros: false,
  });
}

/** Format a RATE_SCALE fraction as a percent string, e.g. 5% → "5", capped fractional digits. */
export function formatPercent(
  rate: bigint,
  maxDecimals: number = PERCENT_DISPLAY_DECIMALS,
): string {
  const scaled = (rate * 100n * 10n ** BigInt(maxDecimals)) / RATE_SCALE;
  return formatFixed(scaled, maxDecimals, maxDecimals, { trimTrailingZeros: true });
}

export function formatUsd(priceScaleAmount: bigint): string {
  // Price / USD amounts use RATE_SCALE (14). Show two human decimals.
  return formatFixed(priceScaleAmount, 14, 2, { trimTrailingZeros: false });
}

export function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

export function percentFromInput(input: string): bigint {
  const bps = parseFixed(input, 4);
  return (bps * RATE_SCALE) / (100n * 10n ** 4n);
}
