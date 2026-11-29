import { existsSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Code on the error raised when the app's own integrity_check finds damage. SQLite's own corruption errors carry
 * errcode 11 (SQLITE_CORRUPT) or 26 (SQLITE_NOTADB) instead; callers classify both as damage by structure, never by
 * message text. */
export const SQLITE_INTEGRITY_FAILURE = 'ALGOPRACTICE_SQLITE_INTEGRITY';
export function integrityFailure(message = 'SQLite integrity check failed'): Error {
  return Object.assign(new Error(message), { code: SQLITE_INTEGRITY_FAILURE });
}

/** Read under the app's single-instance lock, before opening the live writable handle. */
export function withReadOnlyDatabase<T>(path: string, read: (db: DatabaseSync) => T): T {
  // SQLite can create empty sidecars even for a read-only WAL connection. Preserve files already present.
  const absent = [`${path}-wal`, `${path}-shm`].filter(file => !existsSync(file));
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return read(db);
  } finally {
    try { db?.close(); } catch { /* Preserve the result of the read. */ }
    for (const file of absent) {
      try { if (existsSync(file) && (file.endsWith('-shm') || statSync(file).size === 0)) rmSync(file); } catch { /* A leftover sidecar is harmless. */ }
    }
  }
}
