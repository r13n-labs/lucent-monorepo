import {
  chmodSync,
  closeSync,
  openSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

import Database from "better-sqlite3";

export function verifyDatabaseFile<T>(
  path: string,
  label: string,
  verify: (database: Database.Database, absolutePath: string) => T,
  foreignKeys = false,
): T {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`${label} database does not exist: ${absolute}`);
  const file = lstatSync(absolute);
  if (!file.isFile() || file.isSymbolicLink())
    throw new Error(`${label} database must be a regular file, not a symbolic link`);
  if ((file.mode & 0o077) !== 0)
    throw new Error(`${label} database permissions must not grant group or other access`);
  const database = new Database(absolute, { readonly: true, fileMustExist: true });
  try {
    database.pragma("busy_timeout = 5000");
    if (foreignKeys) database.pragma("foreign_keys = ON");
    return verify(database, absolute);
  } finally {
    database.close();
  }
}

export async function backupDatabase<T>(
  database: Database.Database,
  livePath: string,
  destination: string,
  label: string,
  verifyLive: () => unknown,
  report: (path: string) => T | Promise<T>,
): Promise<T> {
  if (livePath === ":memory:") throw new Error(`in-memory ${label} databases cannot be backed up`);
  const target = resolve(destination);
  if (target === livePath)
    throw new Error(`${label} database backup destination must differ from the live database`);
  if (existsSync(target))
    throw new Error(`${label} database backup destination already exists: ${target}`);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  verifyLive();
  // Reserve the output exclusively before SQLite opens it. Concurrent backups
  // must never overwrite or remove a file another caller created.
  closeSync(openSync(target, "wx", 0o600));
  try {
    await database.backup(target);
    chmodSync(target, 0o600);
    return await report(target);
  } catch (error) {
    if (existsSync(target)) unlinkSync(target);
    throw error;
  }
}

export async function restoreDatabase<T extends { sha256: string; bytes: number }>(
  source: string,
  destination: string,
  label: string,
  report: (path: string) => T | Promise<T>,
): Promise<T> {
  const from = resolve(source),
    target = resolve(destination);
  if (from === target)
    throw new Error(`${label} database restore destination must differ from its backup`);
  if (existsSync(target))
    throw new Error(`${label} database restore destination already exists: ${target}`);
  const original = await report(from);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  let created = false;
  try {
    copyFileSync(from, target, constants.COPYFILE_EXCL);
    created = true;
    chmodSync(target, 0o600);
    const restored = await report(target);
    if (original.sha256 !== restored.sha256 || original.bytes !== restored.bytes)
      throw new Error(`restored ${label} database does not match its verified backup`);
    return restored;
  } catch (error) {
    // An exclusive-create failure must never unlink someone else's file.
    if (created && existsSync(target)) unlinkSync(target);
    throw error;
  }
}
