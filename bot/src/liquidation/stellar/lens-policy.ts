import {
  LensDecodeError,
  type LiquidationLensView,
  SUPPORTED_LENS_VERSION,
  requireValue,
} from "../../shared/stellar/lens/lens-codec.js";
import type { BranchPolicy } from "../ports/lucent-reader.js";
import { mainnetPriceFailure } from "./price-failure.js";

/**
 * The branch policy as the lens saw it, built exactly as the individual reads build it for the
 * reviewed mainnet ABI: the frozen price after shutdown, otherwise `fetch_price` (a new terminal
 * failure is an error, not a price), and a price that is not positive is never accepted.
 *
 * This is MONITORING input. The execution path never calls it: it re-reads every value it signs
 * with from the protocol contracts (`StellarLucentReader.readBranchPolicy`).
 */
export function policyFromLensView(view: LiquidationLensView, ledger: bigint): BranchPolicy {
  if (view.lensVersion !== SUPPORTED_LENS_VERSION) {
    throw new LensDecodeError(`unsupported lens version ${view.lensVersion}`);
  }
  const shutdownTime = requireValue("shutdown_time", view.shutdownTime);
  let effectivePrice: bigint;
  let priceFeedUpdatedAt: bigint | null = null;
  if (shutdownTime > 0n) {
    effectivePrice = requireValue("shutdown_price", view.shutdownPrice);
  } else {
    const fetched = requireValue("fetched_price", view.fetchedPrice);
    if (fetched.newFailure) throw mainnetPriceFailure();
    effectivePrice = fetched.price;
    priceFeedUpdatedAt = fetched.updatedAt;
  }
  if (effectivePrice <= 0n) throw new Error("Lucent effective price must be positive");
  return {
    ledger,
    effectivePrice,
    priceFeedUpdatedAt,
    shutdown: shutdownTime > 0n,
    bootstrapping: requireValue("bootstrapping", view.bootstrapping),
    mintingDebtAllowed: requireValue("minting_debt_allowed", view.mintingDebtAllowed),
    pauseGuardian: requireValue("pause_guardian", view.pauseGuardian),
    risk: {
      minimumCollateralRatio: requireValue("minimum_collateral_ratio", view.minimumCollateralRatio),
    },
    activeCount: requireValue("active_count", view.activeCount),
    lastZombieTrove: requireValue("last_zombie_trove", view.lastZombieTrove),
    stabilityPoolDeposits: requireValue("stability_pool_deposits", view.stabilityPoolDeposits),
    versions: {
      branchManager: requireValue("branch_manager_version", view.branchManagerVersion),
      troveManager: requireValue("trove_manager_version", view.troveManagerVersion),
      sortedTroves: requireValue("sorted_troves_version", view.sortedTrovesVersion),
      priceFeed: requireValue("price_feed_version", view.priceFeedVersion),
    },
  };
}

/**
 * Whether two policies agree on everything a candidate decision could depend on. The ledger is
 * left out: two reads taken a moment apart legitimately differ there, and a change that matters
 * shows in the values.
 */
export function policiesAgree(left: BranchPolicy, right: BranchPolicy): boolean {
  return (
    left.effectivePrice === right.effectivePrice &&
    left.priceFeedUpdatedAt === right.priceFeedUpdatedAt &&
    left.shutdown === right.shutdown &&
    left.bootstrapping === right.bootstrapping &&
    left.mintingDebtAllowed === right.mintingDebtAllowed &&
    left.pauseGuardian === right.pauseGuardian &&
    left.risk.minimumCollateralRatio === right.risk.minimumCollateralRatio &&
    left.activeCount === right.activeCount &&
    left.lastZombieTrove === right.lastZombieTrove &&
    left.stabilityPoolDeposits === right.stabilityPoolDeposits &&
    left.versions.branchManager === right.versions.branchManager &&
    left.versions.troveManager === right.versions.troveManager &&
    left.versions.sortedTroves === right.versions.sortedTroves &&
    left.versions.priceFeed === right.versions.priceFeed
  );
}
