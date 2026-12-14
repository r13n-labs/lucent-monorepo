import type { Keypair } from "@stellar/stellar-sdk";
import type { LucentClients } from "../clients.js";
import type { Deployment } from "../deployment.js";
import type { NetworkConfig } from "../network.js";
import { sacBalance } from "./balances.js";

export type ProtocolSnapshot = {
  callerStar: bigint;
  callerColl: bigint;
  activePoolColl: bigint;
  activePoolDebt: bigint;
  defaultPoolColl: bigint;
  defaultPoolDebt: bigint;
  spTotal: bigint;
  spYield: bigint;
  pendingInterest: bigint;
};

export async function snapshotCallerAndPools(opts: {
  network: NetworkConfig;
  deployment: Deployment;
  clients: LucentClients;
  viewer: Keypair;
  caller: string;
}): Promise<ProtocolSnapshot> {
  const star = opts.deployment.assets.star_usd.sac;
  const coll = opts.deployment.assets.native_xlm_sac;
  const [
    callerStar,
    callerColl,
    activePoolColl,
    activePoolDebt,
    defaultPoolColl,
    defaultPoolDebt,
    spTotal,
    spYield,
    pendingInterest,
  ] = await Promise.all([
    sacBalance(opts.network, star, opts.caller, opts.viewer),
    sacBalance(opts.network, coll, opts.caller, opts.viewer),
    opts.clients.activePoolCollateral(opts.viewer),
    opts.clients.activePoolDebt(opts.viewer),
    opts.clients.defaultPoolCollateral(opts.viewer),
    opts.clients.defaultPoolDebt(opts.viewer),
    opts.clients.spTotalDeposits(opts.viewer),
    opts.clients.yieldOwed(opts.viewer),
    opts.clients.pendingInterest(opts.viewer),
  ]);
  return {
    callerStar,
    callerColl,
    activePoolColl,
    activePoolDebt,
    defaultPoolColl,
    defaultPoolDebt,
    spTotal,
    spYield,
    pendingInterest,
  };
}

export function assertSnapshotUnchanged(
  before: ProtocolSnapshot,
  after: ProtocolSnapshot,
  label: string,
): void {
  const keys: (keyof ProtocolSnapshot)[] = [
    "callerStar",
    "callerColl",
    "activePoolColl",
    "activePoolDebt",
    "defaultPoolColl",
    "defaultPoolDebt",
    "spTotal",
    "spYield",
    "pendingInterest",
  ];
  for (const key of keys) {
    if (before[key] !== after[key]) {
      throw new Error(
        `${label}: ${key} changed ${before[key]} -> ${after[key]}`,
      );
    }
  }
}
