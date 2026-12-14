import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

import type { RedemptionAppConfig } from "./schema.js";

const schema = z.object({
  REDEMPTION_ATOMIC_CONTRACT_ID: z.string().refine(StrKey.isValidContract),
  REDEMPTION_ATOMIC_WASM_SHA256: z.string().regex(/^[a-f0-9]{64}$/),
  REDEMPTION_ATOMIC_OWNER: z
    .string()
    .refine((value) => StrKey.isValidContract(value) || StrKey.isValidEd25519PublicKey(value)),
  REDEMPTION_ATOMIC_DEADLINE_SECONDS: z.coerce.number().int().min(30).max(120).default(60),
});

export type AtomicConfig = {
  contractId: string;
  wasmHash: string;
  owner: string;
  deadlineSeconds: number;
};

export function loadAtomicConfig(
  config: RedemptionAppConfig,
  env: NodeJS.ProcessEnv = process.env,
): AtomicConfig {
  const parsed = schema.parse(env);
  const sizing = config.runtime.aquarius?.sizing;
  if (!sizing) throw new Error("atomic mode requires automatic sizing");
  if (sizing.maximumExcessStarUsdBps > 200n)
    throw new Error(
      "atomic executor limits excess starUSD to 200 bps; reduce REDEMPTION_CYCLE_MAX_EXCESS_STARUSD_BPS",
    );
  if (
    config.deployment.branches.length !== 1 ||
    config.deployment.branches[0]?.collateralSac !== config.deployment.nativeXlmSac
  )
    throw new Error("atomic executor supports the single native-XLM branch only");
  return {
    contractId: parsed.REDEMPTION_ATOMIC_CONTRACT_ID,
    wasmHash: parsed.REDEMPTION_ATOMIC_WASM_SHA256,
    owner: parsed.REDEMPTION_ATOMIC_OWNER,
    deadlineSeconds: parsed.REDEMPTION_ATOMIC_DEADLINE_SECONDS,
  };
}
