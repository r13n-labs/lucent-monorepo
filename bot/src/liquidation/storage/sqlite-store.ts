import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import type { TroveSnapshot, TroveStatus } from "../../shared/domain/trove.js";
import type { NormalizedBranch } from "../config/types.js";
import {
  LIQUIDATION_ATTEMPT_STATES,
  ACTIVE_ATTEMPT_STATES,
  type LiquidationAttempt,
  type LiquidationAttemptPatch,
  type LiquidationAttemptState,
  assertAttemptTransition,
  isTerminalAttemptState,
} from "../domain/liquidation-attempt.js";
import type { EventCheckpoint, ProtocolEvent } from "../domain/protocol-event.js";
import type { BranchPolicy } from "../ports/lucent-reader.js";
import type {
  BranchStateUpdate,
  LiquidationSuppression,
  PendingAlert,
  PendingAlertInput,
  SignerLease,
  StateStore,
  StoredBranchState,
} from "../ports/state-store.js";

const ACTIVE_STATES_SQL = ACTIVE_ATTEMPT_STATES.map((state) => `'${state}'`).join(", ");

function validTroveIds(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 6 &&
    value.every((id) => Number.isInteger(id) && id >= 0 && id <= 0xffff_ffff) &&
    new Set(value).size === value.length
  );
}

type BranchStateRow = {
  branch_id: string;
  ready: number;
  latest_ledger: string | null;
  effective_price: string | null;
  minimum_collateral_ratio: string | null;
  active_count: string | null;
  last_zombie_trove: number | null;
  stability_pool_deposits: string | null;
  bootstrapping: number | null;
  minting_debt_allowed: number | null;
  pause_guardian: string | null;
  shutdown: number | null;
  compatibility: StoredBranchState["compatibility"];
  last_reconciled_at: string | null;
  last_error: string | null;
  event_cursor: string | null;
  event_ledger: string | null;
  compatibility_blocked: number;
  compatibility_block_reason: string | null;
  execution_blocked_reason: string | null;
};

type TroveRow = {
  branch_id: string;
  trove_id: number;
  status: TroveStatus;
  entire_collateral: string;
  entire_debt: string;
  annual_interest_rate: string;
  contract_updated_at: string;
  collateral_ratio: string | null;
  liquidation_price: string | null;
  liquidatable: number;
  near_liquidation: number;
  source_ledger: string;
  observed_at: string;
};

type LiquidationAttemptRow = {
  id: string;
  network_fingerprint: string;
  branch_id: string;
  source_account: string;
  trove_ids_json: string;
  state: LiquidationAttemptState;
  simulation_ledger: string | null;
  simulation_result_json: string | null;
  signed_envelope_xdr: string | null;
  transaction_hash: string | null;
  source_sequence: string | null;
  min_time: string | null;
  max_time: string | null;
  inclusion_fee: string | null;
  resource_fee: string | null;
  total_fee: string | null;
  send_started_at: string | null;
  submission_status: string | null;
  submission_response_json: string | null;
  error_classification: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type SignerLeaseRow = {
  network_fingerprint: string;
  source_account: string;
  instance_id: string;
  generation: number;
  heartbeat_at: string;
  expires_at: string;
  owning_attempt_id: string | null;
};

type PendingAlertRow = {
  id: string;
  branch_id: string;
  payload_json: string;
  created_at: string;
};

type LiquidationSuppressionRow = {
  branch_id: string;
  fingerprint: string;
  reason: string;
  updated_at: string;
};

const MIGRATION = `
  CREATE TABLE IF NOT EXISTS branches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    collateral_symbol TEXT NOT NULL,
    config_fingerprint TEXT NOT NULL,
    compatibility_fingerprint TEXT,
    config_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS branch_state (
    branch_id TEXT PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
    ready INTEGER NOT NULL DEFAULT 0,
    latest_ledger TEXT,
    effective_price TEXT,
    minimum_collateral_ratio TEXT,
    active_count TEXT,
    last_zombie_trove INTEGER,
    compatibility TEXT NOT NULL DEFAULT 'unknown',
    last_reconciled_at TEXT,
    last_error TEXT,
    event_cursor TEXT,
    event_ledger TEXT,
    stability_pool_deposits TEXT,
    bootstrapping INTEGER,
    minting_debt_allowed INTEGER,
    pause_guardian TEXT,
    shutdown INTEGER,
    compatibility_blocked INTEGER NOT NULL DEFAULT 0,
    compatibility_block_reason TEXT,
    execution_blocked_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    event_cursor TEXT NOT NULL,
    ledger TEXT NOT NULL,
    closed_at TEXT NOT NULL,
    contract_id TEXT NOT NULL,
    transaction_hash TEXT NOT NULL,
    family TEXT NOT NULL,
    action TEXT NOT NULL,
    topics_json TEXT NOT NULL,
    trove_id INTEGER,
    processing_result TEXT NOT NULL,
    processed_at TEXT NOT NULL,
    PRIMARY KEY (branch_id, event_id)
  );

  CREATE INDEX IF NOT EXISTS events_branch_ledger
    ON events(branch_id, ledger);

  CREATE TABLE IF NOT EXISTS troves (
    branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    trove_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    entire_collateral TEXT NOT NULL,
    entire_debt TEXT NOT NULL,
    annual_interest_rate TEXT NOT NULL,
    contract_updated_at TEXT NOT NULL,
    collateral_ratio TEXT,
    liquidation_price TEXT,
    liquidatable INTEGER NOT NULL,
    near_liquidation INTEGER NOT NULL,
    source_ledger TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (branch_id, trove_id)
  );

  CREATE INDEX IF NOT EXISTS troves_branch_status
    ON troves(branch_id, status);
  CREATE INDEX IF NOT EXISTS troves_branch_candidate
    ON troves(branch_id, liquidatable, near_liquidation);

  CREATE TABLE IF NOT EXISTS liquidation_attempts (
    id TEXT PRIMARY KEY,
    network_fingerprint TEXT NOT NULL,
    branch_id TEXT NOT NULL REFERENCES branches(id),
    source_account TEXT NOT NULL,
    trove_ids_json TEXT NOT NULL,
    state TEXT NOT NULL,
    simulation_ledger TEXT,
    simulation_result_json TEXT,
    signed_envelope_xdr TEXT,
    transaction_hash TEXT,
    source_sequence TEXT,
    min_time TEXT,
    max_time TEXT,
    inclusion_fee TEXT,
    resource_fee TEXT,
    total_fee TEXT,
    send_started_at TEXT,
    submission_status TEXT,
    submission_response_json TEXT,
    error_classification TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS liquidation_attempts_one_active_source
    ON liquidation_attempts(network_fingerprint, source_account)
    WHERE state IN (${ACTIVE_STATES_SQL});

  CREATE INDEX IF NOT EXISTS liquidation_attempts_branch_created
    ON liquidation_attempts(branch_id, created_at);

  CREATE TABLE IF NOT EXISTS signer_leases (
    network_fingerprint TEXT NOT NULL,
    source_account TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    heartbeat_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    owning_attempt_id TEXT REFERENCES liquidation_attempts(id),
    PRIMARY KEY(network_fingerprint, source_account)
  );

  CREATE TABLE IF NOT EXISTS alert_outbox (
    id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );

  CREATE INDEX IF NOT EXISTS alert_outbox_pending
    ON alert_outbox(branch_id, delivered_at, created_at);

  CREATE TABLE IF NOT EXISTS liquidation_suppressions (
    branch_id TEXT PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    reason TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  INSERT INTO settings(key, value) VALUES ('schema_version', '4')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value;
`;

function bigintOrNull(value: string | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function mapBranchState(row: BranchStateRow): StoredBranchState {
  return {
    branchId: row.branch_id,
    ready: row.ready === 1,
    latestLedger: bigintOrNull(row.latest_ledger),
    effectivePrice: bigintOrNull(row.effective_price),
    minimumCollateralRatio: bigintOrNull(row.minimum_collateral_ratio),
    activeCount: bigintOrNull(row.active_count),
    lastZombieTrove: row.last_zombie_trove,
    compatibility: row.compatibility,
    lastReconciledAt: row.last_reconciled_at,
    lastError: row.last_error,
    stabilityPoolDeposits: bigintOrNull(row.stability_pool_deposits),
    bootstrapping: row.bootstrapping === null ? null : row.bootstrapping === 1,
    mintingDebtAllowed: row.minting_debt_allowed === null ? null : row.minting_debt_allowed === 1,
    pauseGuardian: row.pause_guardian,
    shutdown: row.shutdown === null ? null : row.shutdown === 1,
    eventCursor: row.event_cursor,
    eventLedger: bigintOrNull(row.event_ledger),
    compatibilityBlocked: row.compatibility_blocked === 1,
    compatibilityBlockReason: row.compatibility_block_reason,
    executionBlockedReason: row.execution_blocked_reason,
  };
}

function mapTrove(row: TroveRow): TroveSnapshot {
  return {
    branchId: row.branch_id,
    id: row.trove_id,
    status: row.status,
    entireCollateral: BigInt(row.entire_collateral),
    entireDebt: BigInt(row.entire_debt),
    annualInterestRate: BigInt(row.annual_interest_rate),
    updatedAt: BigInt(row.contract_updated_at),
    collateralRatio: bigintOrNull(row.collateral_ratio),
    liquidationPrice: bigintOrNull(row.liquidation_price),
    liquidatable: row.liquidatable === 1,
    nearLiquidation: row.near_liquidation === 1,
    sourceLedger: BigInt(row.source_ledger),
    observedAt: row.observed_at,
  };
}

function mapAttempt(row: LiquidationAttemptRow): LiquidationAttempt {
  const troveIds = JSON.parse(row.trove_ids_json) as unknown;
  if (!validTroveIds(troveIds) || !LIQUIDATION_ATTEMPT_STATES.includes(row.state)) {
    throw new Error(`attempt ${row.id} contains invalid persisted state`);
  }
  return {
    id: row.id,
    networkFingerprint: row.network_fingerprint,
    branchId: row.branch_id,
    sourceAccount: row.source_account,
    troveIds,
    state: row.state,
    simulationLedger: bigintOrNull(row.simulation_ledger),
    simulationResultJson: row.simulation_result_json,
    signedEnvelopeXdr: row.signed_envelope_xdr,
    transactionHash: row.transaction_hash,
    sourceSequence: bigintOrNull(row.source_sequence),
    minTime: bigintOrNull(row.min_time),
    maxTime: bigintOrNull(row.max_time),
    inclusionFee: bigintOrNull(row.inclusion_fee),
    resourceFee: bigintOrNull(row.resource_fee),
    totalFee: bigintOrNull(row.total_fee),
    sendStartedAt: row.send_started_at,
    submissionStatus: row.submission_status,
    submissionResponseJson: row.submission_response_json,
    errorClassification: row.error_classification,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapLease(row: SignerLeaseRow): SignerLease {
  return {
    networkFingerprint: row.network_fingerprint,
    sourceAccount: row.source_account,
    instanceId: row.instance_id,
    generation: row.generation,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
    owningAttemptId: row.owning_attempt_id,
  };
}

const ATTEMPT_PATCH_COLUMNS: Record<keyof LiquidationAttemptPatch, string> = {
  simulationLedger: "simulation_ledger",
  simulationResultJson: "simulation_result_json",
  signedEnvelopeXdr: "signed_envelope_xdr",
  transactionHash: "transaction_hash",
  sourceSequence: "source_sequence",
  minTime: "min_time",
  maxTime: "max_time",
  inclusionFee: "inclusion_fee",
  resourceFee: "resource_fee",
  totalFee: "total_fee",
  sendStartedAt: "send_started_at",
  submissionStatus: "submission_status",
  submissionResponseJson: "submission_response_json",
  errorClassification: "error_classification",
  errorMessage: "error_message",
};

export class SqliteStore implements StateStore {
  readonly #db: Database.Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new Database(path);
    chmodSync(path, 0o600);
    this.#db.pragma("foreign_keys = ON");
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(MIGRATION);
    this.#ensureColumn("branches", "compatibility_fingerprint", "TEXT");
    this.#ensureColumn("branch_state", "event_cursor", "TEXT");
    this.#ensureColumn("branch_state", "event_ledger", "TEXT");
    this.#ensureColumn("branch_state", "stability_pool_deposits", "TEXT");
    this.#ensureColumn("branch_state", "bootstrapping", "INTEGER");
    this.#ensureColumn("branch_state", "minting_debt_allowed", "INTEGER");
    this.#ensureColumn("branch_state", "pause_guardian", "TEXT");
    this.#ensureColumn("branch_state", "shutdown", "INTEGER");
    this.#ensureColumn("branch_state", "compatibility_blocked", "INTEGER NOT NULL DEFAULT 0");
    this.#ensureColumn("branch_state", "compatibility_block_reason", "TEXT");
    this.#ensureColumn("branch_state", "execution_blocked_reason", "TEXT");
  }

  #ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (!columns.some((value) => value.name === column)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  registerBranch(
    branch: NormalizedBranch,
    fingerprint: string,
    approvedCompatibilityFingerprint: string | null = null,
  ): void {
    const now = new Date().toISOString();
    const existing = this.#db
      .prepare("SELECT config_fingerprint, compatibility_fingerprint FROM branches WHERE id = ?")
      .get(branch.id) as
      | { config_fingerprint: string; compatibility_fingerprint: string | null }
      | undefined;
    this.#db
      .prepare(
        `INSERT INTO branches(
          id, name, collateral_symbol, config_fingerprint, compatibility_fingerprint,
          config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          collateral_symbol = excluded.collateral_symbol,
          config_fingerprint = excluded.config_fingerprint,
          compatibility_fingerprint = COALESCE(
            excluded.compatibility_fingerprint,
            branches.compatibility_fingerprint
          ),
          config_json = excluded.config_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        branch.id,
        branch.name,
        branch.collateralSymbol,
        fingerprint,
        approvedCompatibilityFingerprint,
        JSON.stringify(branch, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
        now,
        now,
      );
    this.#db.prepare("INSERT OR IGNORE INTO branch_state(branch_id) VALUES (?)").run(branch.id);
    if (existing && existing.config_fingerprint !== fingerprint) {
      this.#db
        .prepare(
          `UPDATE branch_state SET
             ready = 0, last_error = NULL
           WHERE branch_id = ?`,
        )
        .run(branch.id);
      this.clearLiquidationSuppression(branch.id);
    }
    if (
      existing &&
      approvedCompatibilityFingerprint !== null &&
      existing.compatibility_fingerprint !== approvedCompatibilityFingerprint
    ) {
      this.#db
        .prepare(
          `UPDATE branch_state SET
             ready = 0, compatibility_blocked = 0,
             compatibility_block_reason = NULL, last_error = NULL
           WHERE branch_id = ?`,
        )
        .run(branch.id);
    }
  }

  #writeBranchUpdate(input: BranchStateUpdate): void {
    const block = this.#db
      .prepare(
        `SELECT compatibility_blocked, execution_blocked_reason, latest_ledger
         FROM branch_state WHERE branch_id = ?`,
      )
      .get(input.branchId) as
      | {
          compatibility_blocked: number;
          execution_blocked_reason: string | null;
          latest_ledger: string | null;
        }
      | undefined;
    const storedLedger = block?.latest_ledger;
    if (
      storedLedger !== null &&
      storedLedger !== undefined &&
      BigInt(storedLedger) > input.policy.ledger
    ) {
      throw new Error(
        `stale branch update at ledger ${input.policy.ledger}; stored ledger is ${storedLedger}`,
      );
    }
    const compatibility = block?.compatibility_blocked === 1 ? "incompatible" : input.compatibility;
    const ready =
      input.ready &&
      !input.policy.shutdown &&
      compatibility !== "incompatible" &&
      (block?.execution_blocked_reason ?? null) === null;
    const upsertTrove = this.#db.prepare(
      `INSERT INTO troves(
        branch_id, trove_id, status, entire_collateral, entire_debt,
        annual_interest_rate, contract_updated_at, collateral_ratio,
        liquidation_price, liquidatable, near_liquidation, source_ledger, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(branch_id, trove_id) DO UPDATE SET
        status = excluded.status,
        entire_collateral = excluded.entire_collateral,
        entire_debt = excluded.entire_debt,
        annual_interest_rate = excluded.annual_interest_rate,
        contract_updated_at = excluded.contract_updated_at,
        collateral_ratio = excluded.collateral_ratio,
        liquidation_price = excluded.liquidation_price,
        liquidatable = excluded.liquidatable,
        near_liquidation = excluded.near_liquidation,
        source_ledger = excluded.source_ledger,
        observed_at = excluded.observed_at`,
    );
    for (const trove of input.troves) {
      upsertTrove.run(
        trove.branchId,
        trove.id,
        trove.status,
        trove.entireCollateral.toString(),
        trove.entireDebt.toString(),
        trove.annualInterestRate.toString(),
        trove.updatedAt.toString(),
        trove.collateralRatio?.toString() ?? null,
        trove.liquidationPrice?.toString() ?? null,
        trove.liquidatable ? 1 : 0,
        trove.nearLiquidation ? 1 : 0,
        trove.sourceLedger.toString(),
        trove.observedAt,
      );
    }
    this.#db
      .prepare(
        `UPDATE branch_state SET
          ready = ?, latest_ledger = ?, effective_price = ?,
          minimum_collateral_ratio = ?, active_count = ?, last_zombie_trove = ?,
          stability_pool_deposits = ?,
          bootstrapping = ?, minting_debt_allowed = ?, pause_guardian = ?, shutdown = ?,
          compatibility = ?, last_reconciled_at = COALESCE(?, last_reconciled_at),
          last_error = NULL
        WHERE branch_id = ?`,
      )
      .run(
        ready ? 1 : 0,
        input.policy.ledger.toString(),
        input.policy.effectivePrice.toString(),
        input.policy.risk.minimumCollateralRatio.toString(),
        input.policy.activeCount.toString(),
        input.policy.lastZombieTrove,
        input.policy.stabilityPoolDeposits?.toString() ?? null,
        input.policy.bootstrapping === undefined ? null : input.policy.bootstrapping ? 1 : 0,
        input.policy.mintingDebtAllowed === undefined
          ? null
          : input.policy.mintingDebtAllowed
            ? 1
            : 0,
        input.policy.pauseGuardian ?? null,
        input.policy.shutdown ? 1 : 0,
        compatibility,
        input.reconciledAt ?? null,
        input.branchId,
      );
  }

  saveReconciliation(input: {
    branch: NormalizedBranch;
    policy: BranchPolicy;
    compatibility: StoredBranchState["compatibility"];
    troves: TroveSnapshot[];
    reconciledAt: string;
  }): void {
    this.#saveReadyBranch({
      branchId: input.branch.id,
      policy: input.policy,
      compatibility: input.compatibility,
      troves: input.troves,
      reconciledAt: input.reconciledAt,
    });
  }

  savePolicyRefresh(input: {
    branchId: string;
    policy: BranchPolicy;
    compatibility: StoredBranchState["compatibility"];
    troves: TroveSnapshot[];
  }): void {
    this.#saveReadyBranch(input);
  }

  #saveReadyBranch(input: Omit<BranchStateUpdate, "ready">): void {
    this.#db.transaction(() => this.#writeBranchUpdate({ ...input, ready: true }))();
  }

  saveFailure(branchId: string, error: string): void {
    this.#db
      .prepare("UPDATE branch_state SET ready = 0, last_error = ? WHERE branch_id = ?")
      .run(error, branchId);
  }

  setBranchReady(branchId: string, ready: boolean, error: string | null = null): void {
    this.#db
      .prepare("UPDATE branch_state SET ready = ?, last_error = ? WHERE branch_id = ?")
      .run(ready ? 1 : 0, error, branchId);
  }

  blockBranchCompatibility(branchId: string, reason: string): void {
    this.#db
      .prepare(
        `UPDATE branch_state SET
          ready = 0, compatibility = 'incompatible', compatibility_blocked = 1,
          compatibility_block_reason = ?, last_error = ?
        WHERE branch_id = ?`,
      )
      .run(reason, reason, branchId);
  }

  blockBranchExecution(branchId: string, reason: string): void {
    this.#db
      .prepare(
        `UPDATE branch_state SET
          ready = 0, execution_blocked_reason = ?, last_error = ?
        WHERE branch_id = ?`,
      )
      .run(reason, reason, branchId);
  }

  commitEventPage(input: {
    branchId: string;
    checkpoint: EventCheckpoint;
    events: ProtocolEvent[];
    update: BranchStateUpdate | null;
    alerts?: PendingAlertInput[];
  }): void {
    const insertEvent = this.#db.prepare(
      `INSERT OR IGNORE INTO events(
        branch_id, event_id, event_cursor, ledger, closed_at, contract_id,
        transaction_hash, family, action, topics_json, trove_id,
        processing_result, processed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processed', ?)`,
    );
    this.#db.transaction(() => {
      if (input.update) this.#writeBranchUpdate(input.update);
      const processedAt = new Date().toISOString();
      for (const event of input.events) {
        insertEvent.run(
          input.branchId,
          event.id,
          input.checkpoint.cursor,
          event.ledger.toString(),
          event.closedAt,
          event.contractId,
          event.transactionHash,
          event.family,
          event.action,
          JSON.stringify(event.topics),
          event.troveId,
          processedAt,
        );
      }
      const enqueueAlert = this.#db.prepare(
        `INSERT OR IGNORE INTO alert_outbox(
          id, branch_id, payload_json, created_at, delivered_at
        ) VALUES (?, ?, ?, ?, NULL)`,
      );
      for (const pending of input.alerts ?? []) {
        enqueueAlert.run(pending.id, pending.branchId, JSON.stringify(pending.alert), processedAt);
      }
      this.#db
        .prepare(
          `UPDATE branch_state SET event_cursor = ?, event_ledger = ?
           WHERE branch_id = ? AND (
             event_ledger IS NULL OR
             CAST(event_ledger AS INTEGER) < CAST(? AS INTEGER) OR
             (CAST(event_ledger AS INTEGER) = CAST(? AS INTEGER) AND
               (event_cursor IS NULL OR event_cursor <= ?))
           )`,
        )
        .run(
          input.checkpoint.cursor,
          input.checkpoint.ledger.toString(),
          input.branchId,
          input.checkpoint.ledger.toString(),
          input.checkpoint.ledger.toString(),
          input.checkpoint.cursor,
        );
    })();
  }

  listPendingAlerts(branchId: string, limit: number): PendingAlert[] {
    const rows = this.#db
      .prepare(
        `SELECT id, branch_id, payload_json, created_at
         FROM alert_outbox
         WHERE branch_id = ? AND delivered_at IS NULL
         ORDER BY created_at, id
         LIMIT ?`,
      )
      .all(branchId, limit) as PendingAlertRow[];
    return rows.map((row) => ({
      id: row.id,
      branchId: row.branch_id,
      alert: JSON.parse(row.payload_json) as PendingAlert["alert"],
      createdAt: row.created_at,
    }));
  }

  markAlertDelivered(id: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE alert_outbox SET delivered_at = ?
         WHERE id = ? AND delivered_at IS NULL`,
      )
      .run(new Date().toISOString(), id);
    return result.changes === 1;
  }

  getLiquidationSuppression(branchId: string): LiquidationSuppression | null {
    const row = this.#db
      .prepare("SELECT * FROM liquidation_suppressions WHERE branch_id = ?")
      .get(branchId) as LiquidationSuppressionRow | undefined;
    return row
      ? {
          branchId: row.branch_id,
          fingerprint: row.fingerprint,
          reason: row.reason,
          updatedAt: row.updated_at,
        }
      : null;
  }

  saveLiquidationSuppression(input: Omit<LiquidationSuppression, "updatedAt">): void {
    this.#db
      .prepare(
        `INSERT INTO liquidation_suppressions(branch_id, fingerprint, reason, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(branch_id) DO UPDATE SET
           fingerprint = excluded.fingerprint,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(input.branchId, input.fingerprint, input.reason, new Date().toISOString());
  }

  clearLiquidationSuppression(branchId: string): void {
    this.#db.prepare("DELETE FROM liquidation_suppressions WHERE branch_id = ?").run(branchId);
  }

  listTroves(branchId: string): TroveSnapshot[] {
    const rows = this.#db
      .prepare("SELECT * FROM troves WHERE branch_id = ? ORDER BY trove_id")
      .all(branchId) as TroveRow[];
    return rows.map(mapTrove);
  }

  getTrove(branchId: string, troveId: number): TroveSnapshot | null {
    const row = this.#db
      .prepare("SELECT * FROM troves WHERE branch_id = ? AND trove_id = ?")
      .get(branchId, troveId) as TroveRow | undefined;
    return row ? mapTrove(row) : null;
  }

  listBranchStates(): StoredBranchState[] {
    const rows = this.#db
      .prepare("SELECT * FROM branch_state ORDER BY branch_id")
      .all() as BranchStateRow[];
    return rows.map(mapBranchState);
  }

  getBranchState(branchId: string): StoredBranchState | null {
    const row = this.#db.prepare("SELECT * FROM branch_state WHERE branch_id = ?").get(branchId) as
      | BranchStateRow
      | undefined;
    return row ? mapBranchState(row) : null;
  }

  createLiquidationAttempt(input: {
    id: string;
    networkFingerprint: string;
    branchId: string;
    sourceAccount: string;
    troveIds: number[];
    createdAt?: string;
  }): LiquidationAttempt {
    if (!validTroveIds(input.troveIds)) {
      throw new Error("liquidation attempt requires one to six unique u32 trove IDs");
    }
    const now = input.createdAt ?? new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO liquidation_attempts(
          id, network_fingerprint, branch_id, source_account, trove_ids_json,
          state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'Queued', ?, ?)`,
      )
      .run(
        input.id,
        input.networkFingerprint,
        input.branchId,
        input.sourceAccount,
        JSON.stringify(input.troveIds),
        now,
        now,
      );
    const created = this.getLiquidationAttempt(input.id);
    if (!created) throw new Error(`failed to persist liquidation attempt ${input.id}`);
    return created;
  }

  transitionLiquidationAttempt(
    id: string,
    nextState: LiquidationAttemptState,
    patch: LiquidationAttemptPatch = {},
  ): LiquidationAttempt {
    return this.#db.transaction(() => this.#transitionLiquidationAttempt(id, nextState, patch))();
  }

  #transitionLiquidationAttempt(
    id: string,
    nextState: LiquidationAttemptState,
    patch: LiquidationAttemptPatch = {},
  ): LiquidationAttempt {
    const current = this.getLiquidationAttempt(id);
    if (!current) throw new Error(`unknown liquidation attempt ${id}`);
    assertAttemptTransition(current.state, nextState);
    const assignments = ["state = ?", "updated_at = ?"];
    const now = new Date().toISOString();
    const values: Array<string | number | null> = [nextState, now];
    for (const [key, raw] of Object.entries(patch) as Array<
      [keyof LiquidationAttemptPatch, LiquidationAttemptPatch[keyof LiquidationAttemptPatch]]
    >) {
      if (raw === undefined) continue;
      assignments.push(`${ATTEMPT_PATCH_COLUMNS[key]} = ?`);
      values.push(typeof raw === "bigint" ? raw.toString() : raw);
    }
    if (isTerminalAttemptState(nextState)) {
      assignments.push("completed_at = ?");
      values.push(now);
    }
    values.push(id);
    this.#db
      .prepare(`UPDATE liquidation_attempts SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...values);
    const updated = this.getLiquidationAttempt(id);
    if (!updated) throw new Error(`failed to update liquidation attempt ${id}`);
    return updated;
  }

  getLiquidationAttempt(id: string): LiquidationAttempt | null {
    const row = this.#db.prepare("SELECT * FROM liquidation_attempts WHERE id = ?").get(id) as
      | LiquidationAttemptRow
      | undefined;
    return row ? mapAttempt(row) : null;
  }

  getActiveLiquidationAttempt(
    networkFingerprint: string,
    sourceAccount: string,
  ): LiquidationAttempt | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM liquidation_attempts
         WHERE network_fingerprint = ? AND source_account = ?
           AND state IN (${ACTIVE_STATES_SQL})
         ORDER BY created_at LIMIT 1`,
      )
      .get(networkFingerprint, sourceAccount) as LiquidationAttemptRow | undefined;
    return row ? mapAttempt(row) : null;
  }

  listActiveLiquidationAttempts(): LiquidationAttempt[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM liquidation_attempts
         WHERE state IN (${ACTIVE_STATES_SQL})
         ORDER BY created_at`,
      )
      .all() as LiquidationAttemptRow[];
    return rows.map(mapAttempt);
  }

  acquireSignerLease(input: {
    networkFingerprint: string;
    sourceAccount: string;
    instanceId: string;
    now: string;
    expiresAt: string;
  }): SignerLease | null {
    return this.#db.transaction(() => {
      const existing = this.getSignerLease(input.networkFingerprint, input.sourceAccount);
      if (!existing) {
        this.#db
          .prepare(
            `INSERT INTO signer_leases(
              network_fingerprint, source_account, instance_id, generation,
              heartbeat_at, expires_at, owning_attempt_id
            ) VALUES (?, ?, ?, 1, ?, ?, NULL)`,
          )
          .run(
            input.networkFingerprint,
            input.sourceAccount,
            input.instanceId,
            input.now,
            input.expiresAt,
          );
      } else {
        const sameInstance = existing.instanceId === input.instanceId;
        const expired = Date.parse(existing.expiresAt) <= Date.parse(input.now);
        if (!sameInstance && !expired) return null;
        this.#db
          .prepare(
            `UPDATE signer_leases SET
              instance_id = ?, generation = ?, heartbeat_at = ?, expires_at = ?
             WHERE network_fingerprint = ? AND source_account = ?`,
          )
          .run(
            input.instanceId,
            sameInstance ? existing.generation : existing.generation + 1,
            input.now,
            input.expiresAt,
            input.networkFingerprint,
            input.sourceAccount,
          );
      }
      return this.getSignerLease(input.networkFingerprint, input.sourceAccount);
    })();
  }

  renewSignerLease(lease: SignerLease, now: string, expiresAt: string): SignerLease | null {
    const result = this.#db
      .prepare(
        `UPDATE signer_leases SET heartbeat_at = ?, expires_at = ?
         WHERE network_fingerprint = ? AND source_account = ?
           AND instance_id = ? AND generation = ?`,
      )
      .run(
        now,
        expiresAt,
        lease.networkFingerprint,
        lease.sourceAccount,
        lease.instanceId,
        lease.generation,
      );
    return result.changes === 1
      ? this.getSignerLease(lease.networkFingerprint, lease.sourceAccount)
      : null;
  }

  bindSignerLease(lease: SignerLease, attemptId: string | null): SignerLease {
    const result = this.#db
      .prepare(
        `UPDATE signer_leases SET owning_attempt_id = ?
         WHERE network_fingerprint = ? AND source_account = ?
           AND instance_id = ? AND generation = ?`,
      )
      .run(
        attemptId,
        lease.networkFingerprint,
        lease.sourceAccount,
        lease.instanceId,
        lease.generation,
      );
    if (result.changes !== 1) throw new Error("signer lease was lost");
    const updated = this.getSignerLease(lease.networkFingerprint, lease.sourceAccount);
    if (!updated) throw new Error("signer lease disappeared");
    return updated;
  }

  markLiquidationSendStarted(input: {
    attemptId: string;
    lease: SignerLease;
    now: string;
    expiresAt: string;
  }): { attempt: LiquidationAttempt; lease: SignerLease } {
    return this.#db.transaction(() => {
      const renewed = this.#db
        .prepare(
          `UPDATE signer_leases SET heartbeat_at = ?, expires_at = ?
           WHERE network_fingerprint = ? AND source_account = ?
             AND instance_id = ? AND generation = ?
             AND owning_attempt_id = ? AND expires_at > ?`,
        )
        .run(
          input.now,
          input.expiresAt,
          input.lease.networkFingerprint,
          input.lease.sourceAccount,
          input.lease.instanceId,
          input.lease.generation,
          input.attemptId,
          input.now,
        );
      if (renewed.changes !== 1) throw new Error("signer lease was lost before submission");
      const attempt = this.#transitionLiquidationAttempt(input.attemptId, "SendStarted", {
        sendStartedAt: input.now,
      });
      const lease = this.getSignerLease(input.lease.networkFingerprint, input.lease.sourceAccount);
      if (!lease) throw new Error("signer lease disappeared before submission");
      return { attempt, lease };
    })();
  }

  releaseSignerLease(lease: SignerLease): boolean {
    const result = this.#db
      .prepare(
        `DELETE FROM signer_leases
         WHERE network_fingerprint = ? AND source_account = ?
           AND instance_id = ? AND generation = ? AND owning_attempt_id IS NULL`,
      )
      .run(lease.networkFingerprint, lease.sourceAccount, lease.instanceId, lease.generation);
    return result.changes === 1;
  }

  getSignerLease(networkFingerprint: string, sourceAccount: string): SignerLease | null {
    const row = this.#db
      .prepare("SELECT * FROM signer_leases WHERE network_fingerprint = ? AND source_account = ?")
      .get(networkFingerprint, sourceAccount) as SignerLeaseRow | undefined;
    return row ? mapLease(row) : null;
  }

  close(): void {
    this.#db.close();
  }
}
