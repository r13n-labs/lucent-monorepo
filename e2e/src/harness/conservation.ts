/**
 * Liquidation conservation identities locked by native tests.
 *
 * `ActivePool::debt` already includes `pending_aggregate_interest` and
 * pending batch fees (`contracts/active-pool/src/queries.rs` 91-97).
 * Native liquidation therefore compares the post-call pool sum to the
 * pre-call `active.debt()` **without** adding pending again:
 *
 * - `liquidation_parity.rs` 606, 698, 775: offset == 0 ⇒
 *   `active.debt() + default.debt() == active_debt_before`
 * - offset burns SP-covered debt, so the same sum falls by `debt_offset`.
 *
 * Do not take pending interest as an input.
 */

export function expectedActivePlusDefaultAfter(opts: {
  activeBefore: bigint;
  defaultBefore: bigint;
  debtOffset: bigint;
}): bigint {
  return opts.activeBefore + opts.defaultBefore - opts.debtOffset;
}

/** Native mixed_liquidation: debt_offset + debt_redistributed == entire_debt. */
export function expectedLiquidatedDebt(opts: {
  debtOffset: bigint;
  debtRedistributed: bigint;
}): bigint {
  return opts.debtOffset + opts.debtRedistributed;
}

/**
 * Native mixed_liquidation: SP coll + redistributed + surplus + compensation
 * == entire collateral.
 */
export function expectedLiquidatedCollateral(opts: {
  collateralToSp: bigint;
  collateralRedistributed: bigint;
  borrowerSurplus: bigint;
  liquidatorCompensation: bigint;
}): bigint {
  return (
    opts.collateralToSp +
    opts.collateralRedistributed +
    opts.borrowerSurplus +
    opts.liquidatorCompensation
  );
}

/**
 * Native mixed_liquidation: offsettable = min(entire_debt, deposits - reserve).
 * `liquidation_parity.rs` 236-238.
 */
export function expectedOffsettableDebt(opts: {
  deposits: bigint;
  reserve: bigint;
  entireDebt: bigint;
}): bigint {
  const reserved = opts.deposits < opts.reserve ? opts.deposits : opts.reserve;
  const available = opts.deposits - reserved;
  return opts.entireDebt < available ? opts.entireDebt : available;
}
