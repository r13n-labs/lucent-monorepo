import { parseToken } from "./format.ts";

/**
 * Caller-supplied fee cap when the UI field is left blank.
 * There is no on-chain default for `maximum_upfront_fee`; blank means the user
 * accepts whatever fee the protocol quotes (Soroban i128::MAX).
 */
export const UNCAPPED_UPFRONT_FEE = (1n << 127n) - 1n;

/** Parse an optional max-fee input. Blank → uncapped; otherwise token base units. */
export function resolveMaximumUpfrontFee(input: string): bigint {
  if (input.trim() === "") {
    return UNCAPPED_UPFRONT_FEE;
  }
  return parseToken(input);
}
