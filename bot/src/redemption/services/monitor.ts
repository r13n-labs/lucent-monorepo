import type { RedemptionMetrics } from "../observability/metrics.js";
import type { RedemptionReader, RedemptionSnapshot } from "../ports/redemption-reader.js";

export type RedemptionMonitorStatus = {
  running: boolean;
  refreshing: boolean;
  snapshot: RedemptionSnapshot | null;
  lastSuccessAt: string | null;
  lastError: string | null;
};

type MonitorLogger = {
  info(data: unknown, message: string): void;
  warn(data: unknown, message: string): void;
};

export class RedemptionMonitor {
  #running = false;
  #timer: NodeJS.Timeout | null = null;
  #refresh: Promise<void> | null = null;
  #snapshot: RedemptionSnapshot | null = null;
  #lastSuccessAt: string | null = null;
  #lastError: string | null = null;

  constructor(
    private readonly reader: RedemptionReader,
    private readonly amount: bigint,
    private readonly pollIntervalMs: number,
    private readonly metrics: RedemptionMetrics,
    private readonly logger: MonitorLogger,
    /**
     * A snapshot younger than this is kept, not re-read, while the ledger it was read at is still
     * the latest. Pass half the maximum snapshot age so readiness never relies on a skipped read
     * for longer than it would have waited for the next one; 0 disables skipping.
     */
    private readonly skipUnchangedLedgerWithinMs = 0,
  ) {}

  status(): RedemptionMonitorStatus {
    return {
      running: this.#running,
      refreshing: this.#refresh !== null,
      snapshot: this.#snapshot,
      lastSuccessAt: this.#lastSuccessAt,
      lastError: this.#lastError,
    };
  }

  /**
   * Whether no ledger has closed since the held snapshot, so a re-read would return the same
   * chain state: contract state, prices and the decayed base rate are all functions of the ledger.
   * Only a snapshot read at a single ledger (span 0) can be proven current this way.
   */
  async #ledgerUnchanged(): Promise<boolean> {
    const snapshot = this.#snapshot;
    if (!snapshot || !this.reader.latestLedger || this.skipUnchangedLedgerWithinMs <= 0) {
      return false;
    }
    if (snapshot.ledgerSpan !== 0 || this.#lastSuccessAt === null) return false;
    if (Date.now() - Date.parse(this.#lastSuccessAt) >= this.skipUnchangedLedgerWithinMs) {
      return false;
    }
    return (await this.reader.latestLedger()) === snapshot.ledgerEnd;
  }

  async refresh(): Promise<void> {
    if (this.#refresh) return this.#refresh;
    this.#refresh = (async () => {
      try {
        if (await this.#ledgerUnchanged()) {
          this.metrics.recordSkipped();
          return;
        }
        // The monitor feeds readiness and the quote API only; nothing that signs reads its snapshot.
        const snapshot = this.reader.readMonitoringSnapshot
          ? await this.reader.readMonitoringSnapshot(this.amount)
          : await this.reader.readSnapshot(this.amount);
        this.#snapshot = snapshot;
        this.#lastSuccessAt = new Date().toISOString();
        this.#lastError = null;
        this.metrics.recordSnapshot(snapshot);
      } catch (error) {
        this.#lastError = error instanceof Error ? error.message : String(error);
        this.metrics.recordFailure();
        this.logger.warn({ error: this.#lastError }, "redemption quote refresh failed");
      }
    })();
    try {
      await this.#refresh;
    } finally {
      this.#refresh = null;
    }
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    await this.refresh();
    this.#timer = setInterval(() => void this.refresh(), this.pollIntervalMs);
    this.logger.info({ pollIntervalMs: this.pollIntervalMs }, "redemption monitor started");
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#refresh;
  }
}
