import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import Database from "better-sqlite3";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import { networkFingerprint } from "../../shared/domain/network-identity.js";
import {
  verifyDatabaseFile,
  backupDatabase,
  restoreDatabase,
} from "../../shared/storage/database-files.js";
import type { TtlReviewedInventorySeed } from "../config/inventory-seed.js";
import type {
  TtlActorDiscovery,
  TtlActorLifecycle,
  TtlDynamicActor,
  TtlDynamicActorKind,
  TtlEventCheckpoint,
  TtlInventorySeedIdentity,
  TtlPersistentEvent,
} from "../domain/inventory-state.js";
import {
  TTL_RENEWAL_ATTEMPT_STATES,
  type TtlRenewalAttempt,
  type TtlRenewalAttemptPatch,
  type TtlRenewalAttemptState,
  assertTtlRenewalTransition,
  isTerminalTtlRenewalState,
} from "../domain/renewal-attempt.js";
import type { TtlRenewalBatch } from "../domain/renewal-plan.js";
import type { TtlAuditSnapshot, TtlObservation } from "../domain/ttl-target.js";
import type { TtlInventoryStateStore } from "../ports/inventory-state-store.js";
import type { TtlRenewalStore, TtlSpendSummary } from "../ports/renewal-store.js";
import type { TtlSnapshotStore } from "../ports/ttl-snapshot-store.js";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS ttl_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  environment TEXT NOT NULL,
  network_fingerprint TEXT NOT NULL,
  manifest_fingerprint TEXT NOT NULL,
  initialized_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ttl_audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  observed_at TEXT NOT NULL,
  latest_ledger TEXT NOT NULL,
  static_inventory_complete INTEGER NOT NULL,
  persistent_coverage TEXT NOT NULL,
  blockers_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ttl_targets (
  target_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ledger_key_xdr TEXT NOT NULL,
  contract_id TEXT,
  wasm_hash TEXT,
  roles_json TEXT NOT NULL,
  branch_ids_json TEXT NOT NULL,
  expected_wasm_hash TEXT,
  actual_wasm_hash TEXT,
  latest_ledger TEXT NOT NULL,
  live_until_ledger TEXT,
  remaining_ledgers TEXT,
  state TEXT NOT NULL,
  observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ttl_targets_state_idx ON ttl_targets(state);
CREATE INDEX IF NOT EXISTS ttl_audits_observed_at_idx ON ttl_audits(observed_at DESC);
CREATE TABLE IF NOT EXISTS ttl_renewal_attempts (
  id TEXT PRIMARY KEY,
  network_fingerprint TEXT NOT NULL,
  source_account TEXT NOT NULL,
  plan_fingerprint TEXT NOT NULL,
  target_ids_json TEXT NOT NULL,
  ledger_keys_json TEXT NOT NULL,
  extend_to INTEGER NOT NULL,
  state TEXT NOT NULL,
  preflight_json TEXT NOT NULL,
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
  actual_fee_stroops TEXT,
  send_started_at TEXT,
  submission_status TEXT,
  submission_response_json TEXT,
  confirmed_ledger TEXT,
  postcondition_json TEXT,
  error_classification TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS ttl_renewal_attempts_active_idx
  ON ttl_renewal_attempts(network_fingerprint, source_account, completed_at);
CREATE UNIQUE INDEX IF NOT EXISTS ttl_renewal_attempts_one_active_idx
  ON ttl_renewal_attempts(network_fingerprint, source_account)
  WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS ttl_inventory_seed (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  fingerprint TEXT NOT NULL,
  seed_ledger TEXT NOT NULL,
  source_commit TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  loaded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ttl_dynamic_actors (
  branch_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('candidate', 'active', 'retired')),
  discovery_source TEXT NOT NULL,
  proof_ledger TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (branch_id, actor_kind, actor_id)
);
CREATE INDEX IF NOT EXISTS ttl_dynamic_actors_lifecycle_idx
  ON ttl_dynamic_actors(branch_id, lifecycle, actor_kind);
CREATE TABLE IF NOT EXISTS ttl_inventory_events (
  branch_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  ledger TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  transaction_hash TEXT NOT NULL,
  root TEXT NOT NULL,
  action TEXT NOT NULL,
  topics_json TEXT NOT NULL,
  processing_result TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (branch_id, event_id)
);
CREATE INDEX IF NOT EXISTS ttl_inventory_events_ledger_idx
  ON ttl_inventory_events(branch_id, ledger);
CREATE TABLE IF NOT EXISTS ttl_event_checkpoints (
  branch_id TEXT PRIMARY KEY,
  cursor TEXT NOT NULL,
  ledger TEXT NOT NULL,
  coverage_kind TEXT NOT NULL CHECK (coverage_kind IN ('complete-history', 'reviewed-seed')),
  seed_fingerprint TEXT,
  reconciliation_required INTEGER NOT NULL DEFAULT 0,
  reconciliation_required_ledger TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ttl_controls (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
  policy_fingerprint TEXT,
  last_action TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ttl_cost_events (
  attempt_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  fee_stroops TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ttl_cost_daily (
  day TEXT PRIMARY KEY,
  transaction_count INTEGER NOT NULL,
  entry_count INTEGER NOT NULL,
  fee_stroops TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export type TtlControl = {
  paused: boolean;
  policyFingerprint: string | null;
  lastAction: string;
  updatedAt: string;
};

export type TtlDatabaseIntegrityReport = {
  path: string;
  quickCheck: "ok";
  identityRows: number;
  controlRows: number;
  attemptRows: number;
  activeAttemptRows: number;
  costEventRows: number;
};

export type TtlDatabaseCopyReport = TtlDatabaseIntegrityReport & {
  bytes: number;
  sha256: string;
};

type AttemptRow = {
  id: string;
  network_fingerprint: string;
  source_account: string;
  plan_fingerprint: string;
  target_ids_json: string;
  ledger_keys_json: string;
  extend_to: number;
  state: string;
  preflight_json: string;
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
  actual_fee_stroops: string | null;
  send_started_at: string | null;
  submission_status: string | null;
  submission_response_json: string | null;
  confirmed_ledger: string | null;
  postcondition_json: string | null;
  error_classification: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

const ATTEMPT_PATCH_COLUMNS: Record<keyof TtlRenewalAttemptPatch, string> = {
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
  actualFeeStroops: "actual_fee_stroops",
  sendStartedAt: "send_started_at",
  submissionStatus: "submission_status",
  submissionResponseJson: "submission_response_json",
  confirmedLedger: "confirmed_ledger",
  postconditionJson: "postcondition_json",
  errorClassification: "error_classification",
  errorMessage: "error_message",
};

function parseObservation(row: Record<string, unknown>): TtlObservation {
  const nullableBigInt = (value: unknown): bigint | null =>
    value === null || value === undefined ? null : BigInt(String(value));
  return {
    id: String(row.target_id),
    kind: String(row.kind) as TtlObservation["kind"],
    ledgerKeyXdr: String(row.ledger_key_xdr),
    contractId: row.contract_id === null ? null : String(row.contract_id),
    wasmHash: row.wasm_hash === null ? null : String(row.wasm_hash),
    roles: JSON.parse(String(row.roles_json)) as string[],
    branchIds: JSON.parse(String(row.branch_ids_json)) as string[],
    expectedWasmHash: row.expected_wasm_hash === null ? null : String(row.expected_wasm_hash),
    actualWasmHash: row.actual_wasm_hash === null ? null : String(row.actual_wasm_hash),
    latestLedger: BigInt(String(row.latest_ledger)),
    liveUntilLedger: nullableBigInt(row.live_until_ledger),
    remainingLedgers: nullableBigInt(row.remaining_ledgers),
    state: String(row.state) as TtlObservation["state"],
  };
}

function nullableBigInt(value: string | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function parseAttempt(row: AttemptRow): TtlRenewalAttempt {
  return {
    id: row.id,
    networkFingerprint: row.network_fingerprint,
    sourceAccount: row.source_account,
    planFingerprint: row.plan_fingerprint,
    targetIds: JSON.parse(row.target_ids_json) as string[],
    ledgerKeys: JSON.parse(row.ledger_keys_json) as string[],
    extendTo: row.extend_to,
    state: row.state as TtlRenewalAttemptState,
    preflightJson: row.preflight_json,
    simulationLedger: nullableBigInt(row.simulation_ledger),
    simulationResultJson: row.simulation_result_json,
    signedEnvelopeXdr: row.signed_envelope_xdr,
    transactionHash: row.transaction_hash,
    sourceSequence: nullableBigInt(row.source_sequence),
    minTime: nullableBigInt(row.min_time),
    maxTime: nullableBigInt(row.max_time),
    inclusionFee: nullableBigInt(row.inclusion_fee),
    resourceFee: nullableBigInt(row.resource_fee),
    totalFee: nullableBigInt(row.total_fee),
    actualFeeStroops: nullableBigInt(row.actual_fee_stroops),
    sendStartedAt: row.send_started_at,
    submissionStatus: row.submission_status,
    submissionResponseJson: row.submission_response_json,
    confirmedLedger: nullableBigInt(row.confirmed_ledger),
    postconditionJson: row.postcondition_json,
    errorClassification: row.error_classification,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function verifyDatabaseIntegrity(
  database: Database.Database,
  path: string,
): TtlDatabaseIntegrityReport {
  const quickRows = database.pragma("quick_check") as Array<Record<string, unknown>>;
  if (quickRows.length !== 1 || Object.values(quickRows[0] ?? {})[0] !== "ok") {
    throw new Error("TTL database SQLite quick_check failed");
  }
  const requiredTables = [
    "ttl_identity",
    "ttl_audits",
    "ttl_targets",
    "ttl_renewal_attempts",
    "ttl_inventory_seed",
    "ttl_dynamic_actors",
    "ttl_inventory_events",
    "ttl_event_checkpoints",
    "ttl_controls",
    "ttl_cost_events",
    "ttl_cost_daily",
  ];
  const tableRows = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  const tables = new Set(tableRows.map((row) => row.name));
  const missingTables = requiredTables.filter((table) => !tables.has(table));
  if (missingTables.length > 0) {
    throw new Error(`TTL database is missing tables: ${missingTables.join(", ")}`);
  }
  const scalar = (sql: string): number => {
    const row = database.prepare(sql).get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  };
  const identityRows = scalar("SELECT COUNT(*) AS count FROM ttl_identity");
  const controlRows = scalar("SELECT COUNT(*) AS count FROM ttl_controls");
  if (identityRows !== 1) throw new Error("TTL database must contain exactly one identity row");
  if (controlRows !== 1) throw new Error("TTL database must contain exactly one control row");
  const control = database.prepare("SELECT * FROM ttl_controls WHERE singleton = 1").get() as
    | Record<string, unknown>
    | undefined;
  if (
    !control ||
    ![0, 1].includes(Number(control.paused)) ||
    !Number.isFinite(Date.parse(String(control.updated_at)))
  ) {
    throw new Error("TTL database control state is invalid");
  }
  const attempts = database.prepare("SELECT * FROM ttl_renewal_attempts").all() as AttemptRow[];
  for (const row of attempts) {
    if (!TTL_RENEWAL_ATTEMPT_STATES.includes(row.state as TtlRenewalAttemptState)) {
      throw new Error(`TTL database attempt ${row.id} has an invalid state`);
    }
    const attempt = parseAttempt(row);
    if (isTerminalTtlRenewalState(attempt.state) !== (attempt.completedAt !== null)) {
      throw new Error(`TTL database attempt ${attempt.id} has inconsistent completion state`);
    }
    if (attempt.extendTo < 1 || attempt.targetIds.length < 1 || attempt.ledgerKeys.length < 1) {
      throw new Error(`TTL database attempt ${attempt.id} has invalid scope`);
    }
    if (
      attempt.actualFeeStroops !== null &&
      (attempt.actualFeeStroops < 0n ||
        (attempt.totalFee !== null && attempt.actualFeeStroops > attempt.totalFee))
    ) {
      throw new Error(`TTL database attempt ${attempt.id} has an invalid actual fee`);
    }
  }
  const activeAttemptRows = attempts.filter(
    (attempt) => !isTerminalTtlRenewalState(attempt.state as TtlRenewalAttemptState),
  ).length;
  const overlapping = database
    .prepare(
      `SELECT network_fingerprint, source_account, COUNT(*) AS count
       FROM ttl_renewal_attempts WHERE completed_at IS NULL
       GROUP BY network_fingerprint, source_account HAVING COUNT(*) > 1`,
    )
    .all();
  if (overlapping.length > 0) {
    throw new Error("TTL database contains multiple active attempts for one signer");
  }
  const costs = database.prepare("SELECT * FROM ttl_cost_events").all() as Array<
    Record<string, unknown>
  >;
  const attemptIds = new Set(attempts.map((attempt) => attempt.id));
  const expectedDaily = new Map<
    string,
    { transactionCount: number; entryCount: number; feeStroops: bigint }
  >();
  for (const row of costs) {
    if (BigInt(String(row.fee_stroops)) < 0n || Number(row.entry_count) < 1) {
      throw new Error("TTL database contains an invalid cost event");
    }
    if (!attemptIds.has(String(row.attempt_id))) {
      throw new Error("TTL database cost event references an unknown attempt");
    }
    const day = String(row.day);
    const aggregate = expectedDaily.get(day) ?? {
      transactionCount: 0,
      entryCount: 0,
      feeStroops: 0n,
    };
    aggregate.transactionCount += 1;
    aggregate.entryCount += Number(row.entry_count);
    aggregate.feeStroops += BigInt(String(row.fee_stroops));
    expectedDaily.set(day, aggregate);
  }
  const daily = database.prepare("SELECT * FROM ttl_cost_daily").all() as Array<
    Record<string, unknown>
  >;
  if (daily.length !== expectedDaily.size) {
    throw new Error("TTL database daily cost accounting does not match cost events");
  }
  for (const row of daily) {
    const expected = expectedDaily.get(String(row.day));
    if (
      !expected ||
      Number(row.transaction_count) !== expected.transactionCount ||
      Number(row.entry_count) !== expected.entryCount ||
      BigInt(String(row.fee_stroops)) !== expected.feeStroops
    ) {
      throw new Error("TTL database daily cost accounting is inconsistent");
    }
  }
  return {
    path,
    quickCheck: "ok",
    identityRows,
    controlRows,
    attemptRows: attempts.length,
    activeAttemptRows,
    costEventRows: costs.length,
  };
}

function databaseCopyReport(path: string): TtlDatabaseCopyReport {
  const integrity = TtlSqliteStore.verifyFile(path);
  const bytes = lstatSync(path).size;
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  return { ...integrity, bytes, sha256 };
}

export class TtlSqliteStore implements TtlSnapshotStore, TtlRenewalStore, TtlInventoryStateStore {
  readonly #db: Database.Database;
  readonly #path: string;

  constructor(path: string) {
    this.#path = path === ":memory:" ? path : resolve(path);
    if (this.#path !== ":memory:") {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      chmodSync(dirname(this.#path), 0o700);
    }
    this.#db = new Database(this.#path);
    if (this.#path !== ":memory:") chmodSync(this.#path, 0o600);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(MIGRATION);
    const checkpointColumns = this.#db.pragma("table_info(ttl_event_checkpoints)") as Array<{
      name: string;
    }>;
    if (!checkpointColumns.some((column) => column.name === "reconciliation_required")) {
      this.#db.exec(
        "ALTER TABLE ttl_event_checkpoints ADD COLUMN reconciliation_required INTEGER NOT NULL DEFAULT 1",
      );
    }
    if (!checkpointColumns.some((column) => column.name === "reconciliation_required_ledger")) {
      this.#db.exec(
        "ALTER TABLE ttl_event_checkpoints ADD COLUMN reconciliation_required_ledger TEXT",
      );
      this.#db.exec(
        `UPDATE ttl_event_checkpoints SET reconciliation_required_ledger = ledger
         WHERE reconciliation_required = 1 AND reconciliation_required_ledger IS NULL`,
      );
    }
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO ttl_controls(
          singleton, paused, policy_fingerprint, last_action, updated_at
        ) VALUES (1, 1, NULL, 'database-created', ?)`,
      )
      .run(new Date().toISOString());
  }

  initialize(deployment: NormalizedDeployment): void {
    const fingerprint = networkFingerprint(deployment.networkPassphrase);
    const existing = this.#db.prepare("SELECT * FROM ttl_identity WHERE singleton = 1").get() as
      | {
          environment: string;
          network_fingerprint: string;
          manifest_fingerprint: string;
        }
      | undefined;
    if (
      existing &&
      (existing.environment !== deployment.environment ||
        existing.network_fingerprint !== fingerprint ||
        existing.manifest_fingerprint !== deployment.manifestFingerprint)
    ) {
      throw new Error("TTL database identity does not match the configured deployment manifest");
    }
    if (!existing) {
      this.#db
        .prepare(
          `INSERT INTO ttl_identity(
            singleton, environment, network_fingerprint, manifest_fingerprint, initialized_at
          ) VALUES (1, ?, ?, ?, ?)`,
        )
        .run(
          deployment.environment,
          fingerprint,
          deployment.manifestFingerprint,
          new Date().toISOString(),
        );
    }
  }

  initializeInventorySeed(seed: TtlReviewedInventorySeed): void {
    this.#db.transaction(() => {
      const identity = this.#db
        .prepare("SELECT singleton FROM ttl_identity WHERE singleton = 1")
        .get();
      if (!identity) throw new Error("TTL database must be initialized before loading a seed");
      const existing = this.getInventorySeed();
      if (existing) {
        if (
          existing.fingerprint !== seed.fingerprint ||
          existing.seedLedger !== seed.seedLedger ||
          existing.sourceCommit !== seed.sourceCommit ||
          existing.evidenceSha256 !== seed.evidenceSha256 ||
          existing.reviewedAt !== seed.reviewedAt ||
          existing.reviewer !== seed.reviewer
        ) {
          throw new Error("TTL database is already bound to a different inventory seed");
        }
        return;
      }
      const now = new Date().toISOString();
      this.#db
        .prepare(
          `INSERT INTO ttl_inventory_seed(
            singleton, fingerprint, seed_ledger, source_commit, evidence_sha256,
            reviewed_at, reviewer, loaded_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          seed.fingerprint,
          seed.seedLedger.toString(),
          seed.sourceCommit,
          seed.evidenceSha256,
          seed.reviewedAt,
          seed.reviewer,
          now,
        );
      const insertActor = this.#db.prepare(
        `INSERT INTO ttl_dynamic_actors(
          branch_id, actor_kind, actor_id, lifecycle, discovery_source, proof_ledger, updated_at
        ) VALUES (?, ?, ?, 'candidate', 'reviewed-seed', ?, ?)`,
      );
      for (const branch of seed.branches) {
        for (const actorId of branch.registeredBatchManagers) {
          insertActor.run(
            branch.branchId,
            "registered_batch_manager",
            actorId,
            seed.seedLedger.toString(),
            now,
          );
        }
        for (const actorId of branch.stabilityDepositors) {
          insertActor.run(
            branch.branchId,
            "stability_depositor",
            actorId,
            seed.seedLedger.toString(),
            now,
          );
        }
        for (const actorId of branch.surplusClaimants) {
          insertActor.run(
            branch.branchId,
            "surplus_claimant",
            actorId,
            seed.seedLedger.toString(),
            now,
          );
        }
      }
    })();
  }

  getInventorySeed(): TtlInventorySeedIdentity | null {
    const row = this.#db.prepare("SELECT * FROM ttl_inventory_seed WHERE singleton = 1").get() as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      fingerprint: String(row.fingerprint),
      seedLedger: BigInt(String(row.seed_ledger)),
      sourceCommit: String(row.source_commit),
      evidenceSha256: String(row.evidence_sha256),
      reviewedAt: String(row.reviewed_at),
      reviewer: String(row.reviewer),
      loadedAt: String(row.loaded_at),
    };
  }

  listDynamicActors(branchId: string): TtlDynamicActor[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM ttl_dynamic_actors
         WHERE branch_id = ? ORDER BY actor_kind, actor_id`,
      )
      .all(branchId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      branchId: String(row.branch_id),
      kind: String(row.actor_kind) as TtlDynamicActorKind,
      actorId: String(row.actor_id),
      lifecycle: String(row.lifecycle) as TtlActorLifecycle,
      discoverySource: String(row.discovery_source) as TtlDynamicActor["discoverySource"],
      proofLedger: BigInt(String(row.proof_ledger)),
      updatedAt: String(row.updated_at),
    }));
  }

  updateDynamicActor(input: {
    branchId: string;
    kind: TtlDynamicActorKind;
    actorId: string;
    lifecycle: TtlActorLifecycle;
    proofLedger: bigint;
  }): void {
    if (input.proofLedger < 0n) throw new Error("TTL actor proof ledger must be non-negative");
    const existing = this.#db
      .prepare(
        `SELECT proof_ledger FROM ttl_dynamic_actors
         WHERE branch_id = ? AND actor_kind = ? AND actor_id = ?`,
      )
      .get(input.branchId, input.kind, input.actorId) as { proof_ledger: string } | undefined;
    if (existing && input.proofLedger < BigInt(existing.proof_ledger)) {
      throw new Error("TTL actor proof ledger cannot move backwards");
    }
    this.#db
      .prepare(
        `INSERT INTO ttl_dynamic_actors(
          branch_id, actor_kind, actor_id, lifecycle, discovery_source, proof_ledger, updated_at
        ) VALUES (?, ?, ?, ?, 'reconciliation', ?, ?)
        ON CONFLICT(branch_id, actor_kind, actor_id) DO UPDATE SET
          lifecycle = excluded.lifecycle,
          proof_ledger = excluded.proof_ledger,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.branchId,
        input.kind,
        input.actorId,
        input.lifecycle,
        input.proofLedger.toString(),
        new Date().toISOString(),
      );
  }

  getEventCheckpoint(branchId: string): TtlEventCheckpoint | null {
    const row = this.#db
      .prepare("SELECT * FROM ttl_event_checkpoints WHERE branch_id = ?")
      .get(branchId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      branchId: String(row.branch_id),
      cursor: String(row.cursor),
      ledger: BigInt(String(row.ledger)),
      coverageKind: String(row.coverage_kind) as TtlEventCheckpoint["coverageKind"],
      seedFingerprint: row.seed_fingerprint === null ? null : String(row.seed_fingerprint),
      reconciliationRequired: Number(row.reconciliation_required) === 1,
      reconciliationRequiredLedger:
        row.reconciliation_required_ledger === null
          ? null
          : BigInt(String(row.reconciliation_required_ledger)),
      updatedAt: String(row.updated_at),
    };
  }

  markReconciliationComplete(input: {
    branchId: string;
    expectedCursor: string;
    proofLedger: bigint;
  }): boolean {
    if (input.proofLedger < 0n)
      throw new Error("TTL reconciliation proof ledger must be non-negative");
    return this.#db.transaction(() => {
      const checkpoint = this.getEventCheckpoint(input.branchId);
      if (
        !checkpoint ||
        checkpoint.cursor !== input.expectedCursor ||
        (checkpoint.reconciliationRequiredLedger !== null &&
          checkpoint.reconciliationRequiredLedger > input.proofLedger)
      ) {
        return false;
      }
      this.#db
        .prepare(
          `UPDATE ttl_event_checkpoints SET
             reconciliation_required = 0,
             reconciliation_required_ledger = NULL,
             updated_at = ?
           WHERE branch_id = ? AND cursor = ?`,
        )
        .run(new Date().toISOString(), input.branchId, input.expectedCursor);
      return true;
    })();
  }

  commitEventPage(input: {
    branchId: string;
    events: TtlPersistentEvent[];
    discoveries: TtlActorDiscovery[];
    checkpoint: Omit<TtlEventCheckpoint, "branchId" | "reconciliationRequiredLedger" | "updatedAt">;
  }): void {
    this.#db.transaction(() => {
      if (input.checkpoint.cursor.trim() === "") {
        throw new Error("TTL event checkpoint cursor must not be empty");
      }
      if (input.checkpoint.ledger < 0n) {
        throw new Error("TTL event checkpoint ledger must be non-negative");
      }
      const previous = this.getEventCheckpoint(input.branchId);
      if (previous && input.checkpoint.ledger < previous.ledger) {
        throw new Error("TTL event checkpoint cannot move backwards");
      }
      if (
        previous &&
        (previous.coverageKind !== input.checkpoint.coverageKind ||
          previous.seedFingerprint !== input.checkpoint.seedFingerprint)
      ) {
        throw new Error("TTL event checkpoint coverage identity cannot change");
      }
      if (
        input.checkpoint.coverageKind === "reviewed-seed" &&
        input.checkpoint.seedFingerprint !== this.getInventorySeed()?.fingerprint
      ) {
        throw new Error("TTL event checkpoint is not bound to the loaded inventory seed");
      }
      if (
        input.checkpoint.coverageKind === "complete-history" &&
        input.checkpoint.seedFingerprint !== null
      ) {
        throw new Error("complete-history TTL event coverage must not reference a seed");
      }
      const now = new Date().toISOString();
      const findEvent = this.#db.prepare(
        "SELECT * FROM ttl_inventory_events WHERE branch_id = ? AND event_id = ?",
      );
      const insertEvent = this.#db.prepare(
        `INSERT INTO ttl_inventory_events(
          branch_id, event_id, ledger, contract_id, transaction_hash, root, action,
          topics_json, processing_result, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertedEventIds = new Set<string>();
      for (const event of input.events) {
        if (event.id.trim() === "" || event.ledger < 0n || event.ledger > input.checkpoint.ledger) {
          throw new Error("TTL event has invalid identity or ledger bounds");
        }
        const existing = findEvent.get(input.branchId, event.id) as
          | Record<string, unknown>
          | undefined;
        const topicsJson = JSON.stringify(event.topics);
        if (existing) {
          if (
            String(existing.ledger) !== event.ledger.toString() ||
            String(existing.contract_id) !== event.contractId ||
            String(existing.transaction_hash) !== event.transactionHash ||
            String(existing.root) !== event.root ||
            String(existing.action) !== event.action ||
            String(existing.topics_json) !== topicsJson ||
            String(existing.processing_result) !== event.processingResult
          ) {
            throw new Error(`TTL event identity collision for ${event.id}`);
          }
          continue;
        }
        if (previous && event.ledger < previous.ledger) {
          throw new Error("TTL event page precedes its durable checkpoint");
        }
        insertEvent.run(
          input.branchId,
          event.id,
          event.ledger.toString(),
          event.contractId,
          event.transactionHash,
          event.root,
          event.action,
          topicsJson,
          event.processingResult,
          now,
        );
        insertedEventIds.add(event.id);
      }
      const discoverActor = this.#db.prepare(
        `INSERT INTO ttl_dynamic_actors(
          branch_id, actor_kind, actor_id, lifecycle, discovery_source, proof_ledger, updated_at
        ) VALUES (?, ?, ?, 'candidate', ?, ?, ?)
        ON CONFLICT(branch_id, actor_kind, actor_id) DO UPDATE SET
          lifecycle = 'candidate',
          proof_ledger = excluded.proof_ledger,
          updated_at = excluded.updated_at`,
      );
      for (const discovery of input.discoveries) {
        const event = input.events.find((candidate) => candidate.id === discovery.eventId);
        if (!event)
          throw new Error(`TTL actor discovery references unknown event ${discovery.eventId}`);
        if (event.ledger !== discovery.proofLedger) {
          throw new Error(`TTL actor discovery ledger does not match event ${discovery.eventId}`);
        }
        if (!insertedEventIds.has(discovery.eventId)) continue;
        discoverActor.run(
          input.branchId,
          discovery.kind,
          discovery.actorId,
          "event",
          discovery.proofLedger.toString(),
          now,
        );
      }
      this.#db
        .prepare(
          `INSERT INTO ttl_event_checkpoints(
            branch_id, cursor, ledger, coverage_kind, seed_fingerprint,
            reconciliation_required, reconciliation_required_ledger, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(branch_id) DO UPDATE SET
            cursor = excluded.cursor,
            ledger = excluded.ledger,
            coverage_kind = excluded.coverage_kind,
            seed_fingerprint = excluded.seed_fingerprint,
            reconciliation_required = CASE
              WHEN ttl_event_checkpoints.reconciliation_required = 1
                OR excluded.reconciliation_required = 1 THEN 1
              ELSE 0
            END,
            reconciliation_required_ledger = CASE
              WHEN excluded.reconciliation_required = 1
                THEN excluded.reconciliation_required_ledger
              ELSE ttl_event_checkpoints.reconciliation_required_ledger
            END,
            updated_at = excluded.updated_at`,
        )
        .run(
          input.branchId,
          input.checkpoint.cursor,
          input.checkpoint.ledger.toString(),
          input.checkpoint.coverageKind,
          input.checkpoint.seedFingerprint,
          input.checkpoint.reconciliationRequired ? 1 : 0,
          input.checkpoint.reconciliationRequired ? input.checkpoint.ledger.toString() : null,
          now,
        );
    })();
  }

  saveSnapshot(snapshot: TtlAuditSnapshot): void {
    const insertAudit = this.#db.prepare(
      `INSERT INTO ttl_audits(
        observed_at, latest_ledger, static_inventory_complete, persistent_coverage, blockers_json
      ) VALUES (?, ?, ?, ?, ?)`,
    );
    const upsertTarget = this.#db.prepare(
      `INSERT INTO ttl_targets(
        target_id, kind, ledger_key_xdr, contract_id, wasm_hash, roles_json, branch_ids_json,
        expected_wasm_hash, actual_wasm_hash, latest_ledger, live_until_ledger,
        remaining_ledgers, state, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(target_id) DO UPDATE SET
        kind = excluded.kind,
        ledger_key_xdr = excluded.ledger_key_xdr,
        contract_id = excluded.contract_id,
        wasm_hash = excluded.wasm_hash,
        roles_json = excluded.roles_json,
        branch_ids_json = excluded.branch_ids_json,
        expected_wasm_hash = excluded.expected_wasm_hash,
        actual_wasm_hash = excluded.actual_wasm_hash,
        latest_ledger = excluded.latest_ledger,
        live_until_ledger = excluded.live_until_ledger,
        remaining_ledgers = excluded.remaining_ledgers,
        state = excluded.state,
        observed_at = excluded.observed_at`,
    );
    this.#db.transaction(() => {
      insertAudit.run(
        snapshot.observedAt,
        snapshot.latestLedger.toString(),
        snapshot.staticInventoryComplete ? 1 : 0,
        snapshot.persistentCoverage,
        JSON.stringify(snapshot.blockers),
      );
      for (const target of snapshot.targets) {
        upsertTarget.run(
          target.id,
          target.kind,
          target.ledgerKeyXdr,
          target.contractId,
          target.wasmHash,
          JSON.stringify(target.roles),
          JSON.stringify(target.branchIds),
          target.expectedWasmHash,
          target.actualWasmHash,
          target.latestLedger.toString(),
          target.liveUntilLedger?.toString() ?? null,
          target.remainingLedgers?.toString() ?? null,
          target.state,
          snapshot.observedAt,
        );
      }
    })();
  }

  listTargets(): TtlObservation[] {
    const rows = this.#db.prepare("SELECT * FROM ttl_targets ORDER BY target_id").all() as Array<
      Record<string, unknown>
    >;
    return rows.map(parseObservation);
  }

  createAttempt(input: {
    id: string;
    networkFingerprint: string;
    sourceAccount: string;
    batch: TtlRenewalBatch;
    preflight: unknown;
  }): TtlRenewalAttempt {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO ttl_renewal_attempts(
          id, network_fingerprint, source_account, plan_fingerprint, target_ids_json,
          ledger_keys_json, extend_to, state, preflight_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Created', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.networkFingerprint,
        input.sourceAccount,
        input.batch.fingerprint,
        JSON.stringify(input.batch.targets.map((target) => target.id)),
        JSON.stringify(input.batch.targets.map((target) => target.ledgerKeyXdr)),
        input.batch.extendTo,
        JSON.stringify(input.preflight, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
        now,
        now,
      );
    const attempt = this.getAttempt(input.id);
    if (!attempt) throw new Error(`failed to persist TTL renewal attempt ${input.id}`);
    return attempt;
  }

  getAttempt(id: string): TtlRenewalAttempt | null {
    const row = this.#db.prepare("SELECT * FROM ttl_renewal_attempts WHERE id = ?").get(id) as
      | AttemptRow
      | undefined;
    return row ? parseAttempt(row) : null;
  }

  listActiveAttempts(networkFingerprint: string, sourceAccount: string): TtlRenewalAttempt[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM ttl_renewal_attempts
         WHERE network_fingerprint = ? AND source_account = ? AND completed_at IS NULL
         ORDER BY created_at`,
      )
      .all(networkFingerprint, sourceAccount) as AttemptRow[];
    return rows.map(parseAttempt).filter((attempt) => !isTerminalTtlRenewalState(attempt.state));
  }

  listRecentAttempts(
    networkFingerprint: string,
    sourceAccount: string,
    limit = 20,
  ): TtlRenewalAttempt[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("TTL renewal attempt limit must be between 1 and 100");
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM ttl_renewal_attempts
         WHERE network_fingerprint = ? AND source_account = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(networkFingerprint, sourceAccount, limit) as AttemptRow[];
    return rows.map(parseAttempt);
  }

  transitionAttempt(
    id: string,
    state: TtlRenewalAttemptState,
    patch: TtlRenewalAttemptPatch = {},
  ): TtlRenewalAttempt {
    return this.#db.transaction(() => {
      const current = this.getAttempt(id);
      if (!current) throw new Error(`unknown TTL renewal attempt ${id}`);
      assertTtlRenewalTransition(current.state, state);
      const transitionAt = new Date().toISOString();
      if (
        patch.actualFeeStroops !== undefined &&
        patch.actualFeeStroops !== null &&
        (patch.actualFeeStroops < 0n ||
          (current.totalFee !== null && patch.actualFeeStroops > current.totalFee))
      ) {
        throw new Error("actual TTL renewal fee is outside its persisted fee budget");
      }
      const assignments = ["state = ?", "updated_at = ?"];
      const values: unknown[] = [state, transitionAt];
      for (const [key, value] of Object.entries(patch) as Array<
        [keyof TtlRenewalAttemptPatch, TtlRenewalAttemptPatch[keyof TtlRenewalAttemptPatch]]
      >) {
        assignments.push(`${ATTEMPT_PATCH_COLUMNS[key]} = ?`);
        values.push(typeof value === "bigint" ? value.toString() : value);
      }
      if (isTerminalTtlRenewalState(state)) {
        assignments.push("completed_at = ?");
        values.push(transitionAt);
      }
      values.push(id);
      this.#db
        .prepare(`UPDATE ttl_renewal_attempts SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values);
      const updated = this.getAttempt(id);
      if (!updated) throw new Error(`TTL renewal attempt ${id} disappeared after update`);
      if (
        updated.actualFeeStroops !== null &&
        ["Confirmed", "PostconditionFailed", "Failed"].includes(updated.state)
      ) {
        const day = transitionAt.slice(0, 10);
        const inserted = this.#db
          .prepare(
            `INSERT OR IGNORE INTO ttl_cost_events(
              attempt_id, day, fee_stroops, entry_count, recorded_at
            ) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            updated.id,
            day,
            updated.actualFeeStroops.toString(),
            updated.targetIds.length,
            transitionAt,
          );
        if (inserted.changes === 1) {
          const dayRows = this.#db
            .prepare("SELECT fee_stroops, entry_count FROM ttl_cost_events WHERE day = ?")
            .all(day) as Array<{ fee_stroops: string; entry_count: number }>;
          const dayFee = dayRows.reduce((total, row) => total + BigInt(row.fee_stroops), 0n);
          const dayEntries = dayRows.reduce((total, row) => total + Number(row.entry_count), 0);
          this.#db
            .prepare(
              `INSERT INTO ttl_cost_daily(
                day, transaction_count, entry_count, fee_stroops, updated_at
              ) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(day) DO UPDATE SET
                transaction_count = excluded.transaction_count,
                entry_count = excluded.entry_count,
                fee_stroops = excluded.fee_stroops,
                updated_at = excluded.updated_at`,
            )
            .run(day, dayRows.length, dayEntries, dayFee.toString(), transitionAt);
        }
      }
      return updated;
    })();
  }

  bindControlPolicy(policyFingerprint: string): TtlControl {
    if (!/^[a-f0-9]{64}$/.test(policyFingerprint)) {
      throw new Error("TTL control policy fingerprint must be a lowercase SHA-256 digest");
    }
    return this.#db.transaction(() => {
      const current = this.getControl();
      if (current.policyFingerprint === policyFingerprint) return current;
      const now = new Date().toISOString();
      this.#db
        .prepare(
          `UPDATE ttl_controls SET
             paused = 1, policy_fingerprint = ?, last_action = 'policy-change-auto-pause',
             updated_at = ? WHERE singleton = 1`,
        )
        .run(policyFingerprint, now);
      return this.getControl();
    })();
  }

  getControl(): TtlControl {
    const row = this.#db.prepare("SELECT * FROM ttl_controls WHERE singleton = 1").get() as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new Error("TTL control state is missing");
    return {
      paused: Number(row.paused) === 1,
      policyFingerprint: row.policy_fingerprint === null ? null : String(row.policy_fingerprint),
      lastAction: String(row.last_action),
      updatedAt: String(row.updated_at),
    };
  }

  setPaused(paused: boolean, policyFingerprint: string): TtlControl {
    if (!/^[a-f0-9]{64}$/.test(policyFingerprint)) {
      throw new Error("TTL control policy fingerprint must be a lowercase SHA-256 digest");
    }
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `UPDATE ttl_controls SET paused = ?, policy_fingerprint = ?, last_action = ?, updated_at = ?
         WHERE singleton = 1`,
      )
      .run(paused ? 1 : 0, policyFingerprint, paused ? "operator-pause" : "operator-resume", now);
    return this.getControl();
  }

  getSpendSince(since: string): TtlSpendSummary {
    if (!Number.isFinite(Date.parse(since))) throw new Error("TTL spend window start is invalid");
    const rows = this.#db
      .prepare(
        `SELECT fee_stroops, entry_count FROM ttl_cost_events
         WHERE recorded_at >= ? ORDER BY recorded_at`,
      )
      .all(since) as Array<{ fee_stroops: string; entry_count: number }>;
    return {
      since,
      transactionCount: rows.length,
      entryCount: rows.reduce((total, row) => total + Number(row.entry_count), 0),
      feeStroops: rows.reduce((total, row) => total + BigInt(row.fee_stroops), 0n),
    };
  }

  verifyIntegrity(): TtlDatabaseIntegrityReport {
    return verifyDatabaseIntegrity(this.#db, this.#path);
  }

  static verifyFile(path: string): TtlDatabaseIntegrityReport {
    return verifyDatabaseFile(path, "TTL", (database, absolutePath) =>
      verifyDatabaseIntegrity(database, absolutePath),
    );
  }

  async backup(destination: string): Promise<TtlDatabaseCopyReport> {
    return backupDatabase(
      this.#db,
      this.#path,
      destination,
      "TTL",
      () => this.verifyIntegrity(),
      databaseCopyReport,
    );
  }

  static async restoreVerifiedBackup(
    source: string,
    destination: string,
  ): Promise<TtlDatabaseCopyReport> {
    return restoreDatabase(source, destination, "TTL", databaseCopyReport);
  }

  close(): void {
    this.#db.close();
  }
}
