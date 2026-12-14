// Fixed-point formatting with BigInt only: the monitor reports token amounts
// (1e7), prices/rates/ratios (1e14) and basis points as integer strings that
// can exceed Number.MAX_SAFE_INTEGER.

const INTEGER = /^-?\d+$/;

export const TOKEN_DECIMALS = 7;
export const RATE_DECIMALS = 14;

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Format an integer `raw` (string, number or bigint) divided by 10^decimals,
 * rounded half away from zero to `maxFraction` places. Trailing zeros are kept
 * down to `minFraction`. Returns null when `raw` is not an integer.
 */
export function formatScaled(
  raw: unknown,
  decimals: number,
  maxFraction: number,
  minFraction = 0,
): string | null {
  let value: bigint;
  if (typeof raw === "bigint") value = raw;
  else if (typeof raw === "string" && INTEGER.test(raw)) value = BigInt(raw);
  else if (typeof raw === "number" && Number.isSafeInteger(raw)) value = BigInt(raw);
  else return null;

  const negative = value < 0n;
  const abs = negative ? -value : value;
  const keep = Math.min(maxFraction, decimals);
  const unit = 10n ** BigInt(decimals - keep);
  const rounded = (abs + unit / 2n) / unit;
  const divisor = 10n ** BigInt(keep);
  const whole = rounded / divisor;
  let fraction = (rounded % divisor).toString().padStart(keep, "0");
  while (fraction.length > minFraction && fraction.endsWith("0")) {
    fraction = fraction.slice(0, -1);
  }
  const body = group(whole.toString()) + (fraction ? `.${fraction}` : "");
  return negative && rounded !== 0n ? `-${body}` : body;
}

/** 1e14-scaled ratio -> percentage, e.g. "464501809081861" -> "464.50%". */
export function formatRatio(raw: unknown): string | null {
  const text = formatScaled(raw, RATE_DECIMALS - 2, 2, 2);
  return text === null ? null : `${text}%`;
}

/** 1e14-scaled price -> "$0.128683" (up to 6 places, at least 2). */
export function formatPrice(raw: unknown): string | null {
  const text = formatScaled(raw, RATE_DECIMALS, 6, 2);
  return text === null ? null : `$${text}`;
}

/** 7-decimal base units -> "1,380.0009629". */
export function formatToken(raw: unknown, symbol = "starUSD"): string | null {
  const text = formatScaled(raw, TOKEN_DECIMALS, TOKEN_DECIMALS, 2);
  return text === null ? null : `${text} ${symbol}`;
}

/** Basis points -> percent: 1000 -> "10%", 1 -> "0.01%". */
export function formatBps(raw: unknown): string | null {
  const text = formatScaled(raw, 2, 2, 0);
  return text === null ? null : `${text}%`;
}

/** Ledger sequences and counts are shown as plain integers (no separators). */
export function formatInteger(raw: unknown): string | null {
  if (typeof raw === "string" && /^\d+$/.test(raw)) return raw.replace(/^0+(?=\d)/, "");
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  return null;
}

/** Seconds -> "45 s", "5 min", "3 h 10 min". */
export function formatSeconds(raw: unknown): string | null {
  let seconds: number;
  if (typeof raw === "number" && Number.isFinite(raw)) seconds = raw;
  else if (typeof raw === "string" && INTEGER.test(raw)) seconds = Number(raw);
  else return null;
  if (!Number.isFinite(seconds)) return null;
  const sign = seconds < 0 ? "-" : "";
  const abs = Math.floor(Math.abs(seconds));
  if (abs < 120) return `${sign}${abs} s`;
  if (abs < 7200) return `${sign}${Math.floor(abs / 60)} min`;
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  return `${sign}${hours} h${minutes ? ` ${minutes} min` : ""}`;
}

export function formatMilliseconds(raw: unknown): string | null {
  if (typeof raw === "string" && INTEGER.test(raw)) return formatSeconds(Math.floor(Number(raw) / 1000));
  if (typeof raw === "number" && Number.isFinite(raw)) return formatSeconds(Math.floor(raw / 1000));
  return null;
}

const HASH = /^[a-f0-9]{64}$/;

export function isTxHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

export function shortHash(hash: string): string {
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}

export type Network = "testnet" | "mainnet";

export function parseNetwork(value: unknown): Network | null {
  return value === "testnet" || value === "mainnet" ? value : null;
}

/** Explorer link only for a strict 64-hex hash and a known network. */
export function explorerTxUrl(network: Network | null, hash: unknown): string | null {
  if (!network || !isTxHash(hash)) return null;
  return `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}/tx/${hash}`;
}

const CONTRACT_ID = /^C[A-Z2-7]{55}$/;

export function isContractId(value: unknown): value is string {
  return typeof value === "string" && CONTRACT_ID.test(value);
}

export function shortContractId(id: string): string {
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

/** Explorer link only for a strict Stellar contract ID and a known network. */
export function explorerContractUrl(network: Network | null, id: unknown): string | null {
  if (!network || !isContractId(id)) return null;
  return `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}/contract/${id}`;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
