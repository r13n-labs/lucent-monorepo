/**
 * The mainnet-v1 feed commits terminal failure from `price()` and returns the last-good price
 * instead of an error, so a plain `price()` simulation cannot tell live from frozen. Its
 * BranchManager exposes the permissionless `fetch_price()` whose `new_failure` flag does.
 */
export function mainnetPriceFailure(): Error {
  return new Error(
    "Lucent price feed reports a new terminal failure: the price is frozen at last-good and branch shutdown is not yet committed",
  );
}
