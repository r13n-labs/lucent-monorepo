import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";
import { z } from "zod";

import { bigintJson as atomicJson } from "../../shared/serialization/json.js";

export { atomicJson };

export type AtomicAttempt = {
  hash: string;
  envelope: string;
  nonce: string;
  sourceSequence: string;
  maxTime: string;
  settlementInput: string;
  state: "Signed" | "Confirmed" | "Failed" | "Expired";
  createdAt: string;
  updatedAt: string;
  planJson: string;
  resultJson: string | null;
};

const positiveInteger = z.string().regex(/^[1-9][0-9]*$/);
const objectJson = z.string().refine((value) => {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}, "journal JSON must contain an object");
const attemptSchema = z
  .object({
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    envelope: z.string().min(1),
    nonce: positiveInteger.refine((v) => BigInt(v) < 1n << 64n),
    sourceSequence: positiveInteger.refine((v) => BigInt(v) < 1n << 63n),
    maxTime: positiveInteger.refine((v) => BigInt(v) <= BigInt(Number.MAX_SAFE_INTEGER)),
    settlementInput: positiveInteger.refine((v) => BigInt(v) < 1n << 127n),
    state: z.enum(["Signed", "Confirmed", "Failed", "Expired"]),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    planJson: objectJson,
    resultJson: objectJson.nullable(),
  })
  .refine(
    (a) => (a.state === "Signed" ? a.resultJson === null : a.resultJson !== null),
    "journal state and result disagree",
  );

/** A separate durable journal: an atomic attempt is never a legacy three-leg cycle. */
export class AtomicStore {
  private readonly db: Database.Database;
  constructor(path: string, scope: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile())
        throw new Error("atomic journal must use regular files, not symlinks");
    }
    this.db = new Database(path);
    try {
      chmodSync(path, 0o600);
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = FULL");
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS atomic_scope (scope TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS atomic_attempts (
        hash TEXT PRIMARY KEY, envelope TEXT NOT NULL, nonce TEXT NOT NULL,
        sourceSequence TEXT NOT NULL, maxTime TEXT NOT NULL, settlementInput TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('Signed','Confirmed','Failed','Expired')),
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, planJson TEXT NOT NULL, resultJson TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending_atomic ON atomic_attempts(state) WHERE state='Signed';
    `);
      const bindings = this.db.prepare("SELECT scope FROM atomic_scope").all() as {
        scope: string;
      }[];
      if (bindings.length > 1 || (bindings[0] && bindings[0].scope !== scope))
        throw new Error("atomic journal belongs to a different network, contract or operator");
      if (!bindings.length) this.db.prepare("INSERT INTO atomic_scope VALUES (?)").run(scope);
      if (this.db.pragma("quick_check", { simple: true }) !== "ok")
        throw new Error("atomic journal integrity check failed");
      for (const row of this.db.prepare("SELECT * FROM atomic_attempts").all())
        attemptSchema.parse(row);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
  pending(): AtomicAttempt | null {
    const row = this.db.prepare("SELECT * FROM atomic_attempts WHERE state='Signed'").get();
    return row ? attemptSchema.parse(row) : null;
  }
  get(hash: string): AtomicAttempt | null {
    const row = this.db.prepare("SELECT * FROM atomic_attempts WHERE hash=?").get(hash);
    return row ? attemptSchema.parse(row) : null;
  }
  saveSigned(attempt: AtomicAttempt): void {
    attemptSchema.parse(attempt);
    if (attempt.state !== "Signed") throw new Error("only signed attempts can enter the journal");
    this.db
      .prepare(
        "INSERT INTO atomic_attempts VALUES (@hash,@envelope,@nonce,@sourceSequence,@maxTime,@settlementInput,@state,@createdAt,@updatedAt,@planJson,@resultJson)",
      )
      .run(attempt);
  }
  finish(hash: string, state: "Confirmed" | "Failed" | "Expired", result: unknown): void {
    const resultJson = objectJson.parse(atomicJson(result));
    const changed = this.db
      .prepare(
        "UPDATE atomic_attempts SET state=?, resultJson=?, updatedAt=? WHERE hash=? AND state='Signed'",
      )
      .run(state, resultJson, new Date().toISOString(), hash);
    if (changed.changes !== 1)
      throw new Error("atomic journal transition did not update one pending attempt");
  }
  spentSince(since: string): bigint {
    const rows = this.db
      .prepare(
        "SELECT settlementInput FROM atomic_attempts WHERE createdAt>=? AND state IN ('Signed','Confirmed')",
      )
      .all(since) as { settlementInput: string }[];
    return rows.reduce((total, row) => total + BigInt(row.settlementInput), 0n);
  }
  lastConfirmedAt(): string | null {
    const row = this.db
      .prepare(
        "SELECT updatedAt FROM atomic_attempts WHERE state='Confirmed' ORDER BY updatedAt DESC LIMIT 1",
      )
      .get() as { updatedAt: string } | undefined;
    return row?.updatedAt ?? null;
  }
}
