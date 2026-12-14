import type { Keypair } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../network.js";
import { parseI128 } from "../amounts.js";
import {
  addressArg,
  invokeContract,
  viewContract,
} from "./invoke.js";

export async function sacBalance(
  network: NetworkConfig,
  sac: string,
  owner: string,
  viewer: Keypair,
): Promise<bigint> {
  const raw = await viewContract(
    network,
    sac,
    "balance",
    [addressArg(owner)],
    viewer,
  );
  return parseI128(raw);
}

export async function transferSac(opts: {
  network: NetworkConfig;
  sac: string;
  from: Keypair;
  to: string;
  amount: bigint;
  /** Stellar CLI identity alias for `from` (e.g. e2e-borrower_a). */
  fromIdentity?: string;
}): Promise<void> {
  // Prefer CLI for SAC transfer auth reliability on local Quickstart.
  if (opts.fromIdentity) {
    const { cliInvokeJson } = await import("./cli-invoke.js");
    cliInvokeJson({
      network: opts.network,
      sourceIdentity: opts.fromIdentity,
      contractId: opts.sac,
      method: "transfer",
      args: [
        "--from",
        opts.from.publicKey(),
        "--to",
        opts.to,
        "--amount",
        opts.amount.toString(),
      ],
      send: true,
    });
    return;
  }
  await invokeContract({
    network: opts.network,
    contractId: opts.sac,
    method: "transfer",
    args: [
      addressArg(opts.from.publicKey()),
      addressArg(opts.to),
      { type: "i128", value: opts.amount },
    ],
    source: opts.from,
  });
}

export function assertEq(
  actual: bigint | number | string,
  expected: bigint | number | string,
  label: string,
): void {
  const a = typeof actual === "bigint" ? actual : BigInt(actual);
  const e = typeof expected === "bigint" ? expected : BigInt(expected);
  if (a !== e) {
    throw new Error(`${label}: expected ${e}, got ${a}`);
  }
}

export function assertGte(
  actual: bigint,
  minimum: bigint,
  label: string,
): void {
  if (actual < minimum) {
    throw new Error(`${label}: expected >= ${minimum}, got ${actual}`);
  }
}

export function assertLte(
  actual: bigint,
  maximum: bigint,
  label: string,
): void {
  if (actual > maximum) {
    throw new Error(`${label}: expected <= ${maximum}, got ${actual}`);
  }
}
