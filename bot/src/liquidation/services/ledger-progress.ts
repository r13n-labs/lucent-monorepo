/**
 * How long the keeper may rely on "no new ledger" before it must look again.
 *
 * Mainnet closes a ledger about every 5 to 6 seconds. The branch worker skips its policy refresh
 * when no ledger has closed since the stored policy was read, but only while the stored policy is
 * younger than this, so a stuck or lagging event endpoint can delay detection by at most one
 * ledger interval beyond the tick that notices it. Six seconds is the slow end of the nominal
 * close time; a shorter bound would refresh on nearly every tick and give up the saving, a longer
 * one would let a ledger close unseen.
 */
export const LEDGER_INTERVAL_MS = 6_000;

/**
 * How long no new ledger may be observed before readiness reports it. About five nominal ledger
 * intervals: a slow ledger or two must not flap readiness, a halted network or a node that has
 * stopped advancing must.
 */
export const LEDGER_PROGRESS_TIMEOUT_MS = 30_000;

type Observation = { ledger: bigint; at: number };

/**
 * The newest ledger each branch has seen from any source (event tip, `getHealth`, the contract
 * reads of a policy refresh) and when it first saw it. A source that stops advancing, or goes
 * backwards, never moves the clock, so `stalledMs` grows while progress is unknown.
 */
export class LedgerProgress {
  readonly #observations = new Map<string, Observation>();
  readonly #clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.#clock = clock;
  }

  observe(branchId: string, ledger: bigint): void {
    const known = this.#observations.get(branchId);
    if (known === undefined || ledger > known.ledger) {
      this.#observations.set(branchId, { ledger, at: this.#clock() });
    }
  }

  /** Milliseconds since the newest ledger was first seen; null before any observation. */
  stalledMs(branchId: string): number | null {
    const known = this.#observations.get(branchId);
    return known === undefined ? null : this.#clock() - known.at;
  }

  /** The readiness reason for a branch whose ledger progress cannot be established, or null. */
  readinessReason(branchId: string): string | null {
    const stalled = this.stalledMs(branchId);
    if (stalled === null || stalled <= LEDGER_PROGRESS_TIMEOUT_MS) return null;
    return `${branchId} ledger progress unknown: no new ledger observed for ${Math.round(stalled / 1_000)}s`;
  }
}
