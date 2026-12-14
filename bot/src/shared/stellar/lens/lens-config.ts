import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

/**
 * Configuration of the optional read-only lens contract (`contracts/lucent-lens`), which lets a
 * keeper's monitoring cycle read a whole branch with one simulation instead of a dozen. OFF unless
 * both the contract ID and its reviewed Wasm hash are set.
 */
export type LensConfig = {
  contractId: string;
  /** SHA-256 of the lens Wasm the keeper accepts, verified on chain like every protocol contract. */
  wasmHash: string;
  /** How often a lens read is compared with the individual reads before it is trusted again. */
  crossCheckIntervalMs: number;
  /** How long individual reads are used after a failed lens call, hash mismatch or disagreement. */
  fallbackCooldownMs: number;
  /** Troves per branch the redemption lens view walks in one call (the contract caps it at 16). */
  maxTargets: number;
};

export const lensEnvironmentFields = {
  LUCENT_LENS_CONTRACT_ID: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional(),
  ),
  LUCENT_LENS_WASM_HASH: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional(),
  ),
  LENS_CROSS_CHECK_INTERVAL_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(60_000),
  LENS_FALLBACK_COOLDOWN_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(300_000),
  LENS_MAX_TARGETS: z.coerce.number().int().min(1).max(16).default(8),
};

type LensEnvironment = {
  LUCENT_LENS_CONTRACT_ID?: string | undefined;
  LUCENT_LENS_WASM_HASH?: string | undefined;
  LENS_CROSS_CHECK_INTERVAL_MS: number;
  LENS_FALLBACK_COOLDOWN_MS: number;
  LENS_MAX_TARGETS: number;
};

export function resolveLensConfig(environment: LensEnvironment): LensConfig | null {
  const contractId = environment.LUCENT_LENS_CONTRACT_ID;
  const wasmHash = environment.LUCENT_LENS_WASM_HASH;
  if (contractId === undefined && wasmHash === undefined) return null;
  if (contractId === undefined || wasmHash === undefined) {
    throw new Error(
      "LUCENT_LENS_CONTRACT_ID and LUCENT_LENS_WASM_HASH must be configured together",
    );
  }
  if (!StrKey.isValidContract(contractId)) {
    throw new Error("LUCENT_LENS_CONTRACT_ID must be a valid Stellar contract ID");
  }
  if (!/^[0-9a-f]{64}$/.test(wasmHash)) {
    throw new Error("LUCENT_LENS_WASM_HASH must be 64 lowercase hexadecimal characters");
  }
  return {
    contractId,
    wasmHash,
    crossCheckIntervalMs: environment.LENS_CROSS_CHECK_INTERVAL_MS,
    fallbackCooldownMs: environment.LENS_FALLBACK_COOLDOWN_MS,
    maxTargets: environment.LENS_MAX_TARGETS,
  };
}
