import { existsSync, statSync } from 'node:fs'

import type { Translator } from '../i18n.js'

export interface SqliteSnapshotOk {
  ok: true
  file: string
  size: number
}

export interface SqliteSnapshotFail {
  ok: false
  reason: string
}

/**
 * Consistent snapshot of a (possibly live, WAL-mode) SQLite database via VACUUM INTO.
 * Never opens the source read-write; never falls back to copying the live file.
 */
export async function snapshotSqlite(localPath: string, outFile: string, t: Translator): Promise<SqliteSnapshotOk | SqliteSnapshotFail> {
  let DatabaseSync: (new (path: string, options?: { readOnly?: boolean }) => {
    exec(sql: string): void
    close(): void
  }) | undefined
  try {
    const mod = (await import('node:sqlite')) as unknown as {
      DatabaseSync?: new (path: string, options?: { readOnly?: boolean }) => {
        exec(sql: string): void
        close(): void
      }
    }
    DatabaseSync = mod.DatabaseSync
  } catch {
    DatabaseSync = undefined
  }
  if (DatabaseSync === undefined) return { ok: false, reason: t('sqlite.error.unsupported') }
  if (existsSync(outFile)) return { ok: false, reason: t('sqlite.error.targetExists') }
  let db:
    | {
        exec(sql: string): void
        close(): void
      }
    | undefined
  try {
    db = new DatabaseSync(localPath, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 5000')
    } catch {
      // busy_timeout is best-effort
    }
    // VACUUM INTO doesn't accept bound parameters for the target path.
    db.exec(`VACUUM INTO '${outFile.replace(/'/g, "''")}'`)
    db.close()
    db = undefined
    const info = statSync(outFile)
    return { ok: true, file: outFile, size: info.size }
  } catch (error) {
    try {
      db?.close()
    } catch {
      // ignore
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
