import { closeSync, existsSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'

import type { ConflictPolicy, DataFilePreview } from '../../shared/types.js'
import type { Translator } from '../i18n.js'
import type { HostPaths } from '../paths.js'
import type { RemotePaths } from '../runtime/manager.js'
import type { SshTransport } from '../ssh/transport.js'
import { mkdirp } from './config.js'
import { snapshotSqlite } from './sqlite.js'

export interface LocalDataRoot {
  kind: 'profile' | 'home'
  localDir: string
}

const SECRET_PATH_PATTERNS: RegExp[] = [
  /^secrets?\.json$/i,
  /secret/i,
  /\.credentials\.ya?ml$/i,
  /^\.env($|\.)/i,
  /\.(pem|key)$/i,
  /^id_(rsa|ed25519|ecdsa)/i,
  /password|passwd|passphrase/i,
  /token/i,
]

const VOLATILE_DIRS = new Set(['logs', 'cache', 'tmp', '.git', 'node_modules'])
const VOLATILE_FILE_PATTERNS: RegExp[] = [/\.log$/i, /\.lock$/i, /\.tmp$/i, /\.pid$/i]
const SQLITE_EXT = /\.(sqlite|sqlite3|db)$/i

function toPosix(rel: string): string {
  return rel.split(/[\\/]+/).join('/')
}

export function packageDataRoots(paths: HostPaths, packageName: string): LocalDataRoot[] {
  const roots: LocalDataRoot[] = []
  const profileData = join(paths.profileDir, 'data', packageName)
  if (existsSync(profileData)) roots.push({ kind: 'profile', localDir: profileData })
  const homeData = join(paths.localHome, 'data', packageName)
  if (existsSync(homeData)) roots.push({ kind: 'home', localDir: homeData })
  return roots
}

function isSqliteFile(absPath: string, name: string, size: number): boolean {
  if (SQLITE_EXT.test(name)) return true
  if (size < 16) return false
  try {
    const fd = openSync(absPath, 'r')
    try {
      const header = Buffer.alloc(16)
      const read = readSync(fd, header, 0, 16, 0)
      return read === 16 && header.toString('latin1') === 'SQLite format 3\u0000'
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

interface WalkEntry {
  rel: string
  abs: string
  size: number
  skipped?: string
}

function walkDataDir(rootDir: string, packageName: string, t: Translator): WalkEntry[] {
  const result: WalkEntry[] = []
  const visit = (absDir: string, relDir: string): void => {
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      const abs = join(absDir, entry.name)
      if (entry.isSymbolicLink()) {
        result.push({ rel, abs, size: 0, skipped: t('data.skip.symlink') })
        continue
      }
      if (entry.isDirectory()) {
        if (VOLATILE_DIRS.has(entry.name) || SECRET_PATH_PATTERNS.some((pattern) => pattern.test(entry.name))) {
          result.push({ rel, abs, size: 0, skipped: t('data.skip.volatileDir') })
          continue
        }
        visit(abs, rel)
        continue
      }
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (lower.endsWith('-wal') || lower.endsWith('-shm')) {
        result.push({ rel, abs, size: 0, skipped: t('data.skip.sqliteCompanion') })
        continue
      }
      let size = 0
      try {
        size = statSync(abs).size
      } catch {
        continue
      }
      const segments = rel.split('/')
      if (SECRET_PATH_PATTERNS.some((pattern) => pattern.test(entry.name) || segments.some((s) => pattern.test(s)))) {
        result.push({ rel, abs, size, skipped: t('data.skip.secret') })
        continue
      }
      if (VOLATILE_FILE_PATTERNS.some((pattern) => pattern.test(entry.name))) {
        result.push({ rel, abs, size, skipped: t('data.skip.tempLock') })
        continue
      }
      result.push({ rel, abs, size })
    }
  }
  visit(rootDir, '')
  return result
}

/** Preview list of plugin data files; `path` is `<rootKind>:<relativePath>`. */
export function collectDataPlan(
  paths: HostPaths,
  packageName: string,
  t: Translator,
  maxFileBytes = 50 * 1024 * 1024,
): DataFilePreview[] {
  const files: DataFilePreview[] = []
  for (const root of packageDataRoots(paths, packageName)) {
    for (const entry of walkDataDir(root.localDir, packageName, t)) {
      const key = `${root.kind}:${toPosix(entry.rel)}`
      if (entry.skipped !== undefined) {
        files.push({ path: key, size: entry.size, sqlite: false, skipped: entry.skipped })
        continue
      }
      const sqlite = isSqliteFile(entry.abs, posix.basename(entry.rel), entry.size)
      if (entry.size > maxFileBytes) {
        files.push({ path: key, size: entry.size, sqlite, skipped: t('data.skip.tooLarge') })
        continue
      }
      files.push({ path: key, size: entry.size, sqlite })
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

function remoteTargetPath(
  paths: RemotePaths,
  packageName: string,
  kind: 'profile' | 'home',
  rel: string,
  t: Translator,
): string {
  const relative = toPosix(rel)
  if (relative.split('/').includes('..')) throw new Error(t('data.error.illegalPath', { path: rel }))
  return kind === 'profile'
    ? posix.join(paths.profileDir, 'data', packageName, relative)
    : posix.join(paths.homeDir, 'data', packageName, relative)
}

export interface DataSyncSummary {
  copied: number
  overwritten: number
  skipped: number
  sqliteCopied: number
  sqliteSkipped: number
  errors: string[]
}

async function backupRemoteFile(
  sftp: Awaited<ReturnType<SshTransport['sftp']>>,
  remotePath: string,
  backupPath: string,
  log: (line: string) => void,
  t: Translator,
): Promise<boolean> {
  const stat = await sftp.stat(remotePath).catch(() => undefined)
  if (stat === undefined || !stat.isFile) return false
  const data = await sftp.readFile(remotePath)
  await mkdirp(sftp, posix.dirname(backupPath), t)
  await sftp.writeFile(backupPath, data, 0o600)
  log(t('data.log.backup', { from: remotePath, to: backupPath }))
  return true
}

export async function syncDataToRemote(
  transport: SshTransport,
  paths: RemotePaths,
  packageName: string,
  roots: LocalDataRoot[],
  files: DataFilePreview[],
  policy: ConflictPolicy,
  backupDir: string,
  sqliteEnabled: boolean,
  log: (line: string) => void,
  t: Translator,
): Promise<DataSyncSummary> {
  const summary: DataSyncSummary = { copied: 0, overwritten: 0, skipped: 0, sqliteCopied: 0, sqliteSkipped: 0, errors: [] }
  const included = files.filter((file) => file.skipped === undefined)
  if (included.length === 0) return summary
  const sftp = await transport.sftp()
  const rootByKind = new Map(roots.map((root) => [root.kind, root.localDir]))
  const tempDir = mkdtempSync(join(tmpdir(), 'drw-sqlite-'))
  try {
    for (const file of included) {
      const sep = file.path.indexOf(':')
      const kind = file.path.slice(0, sep) as 'profile' | 'home'
      const rel = file.path.slice(sep + 1)
      const localRoot = rootByKind.get(kind)
      if (localRoot === undefined) continue
      const localAbs = join(localRoot, ...rel.split('/'))
      if (!existsSync(localAbs)) continue
      const target = remoteTargetPath(paths, packageName, kind, rel, t)
      const existsRemote = (await sftp.stat(target).catch(() => undefined))?.isFile === true
      if (existsRemote && policy === 'keepRemote') {
        summary.skipped += 1
        continue
      }
      const backupTarget = posix.join(backupDir, 'data', kind, packageName, rel)
      try {
        if (file.sqlite) {
          if (!sqliteEnabled) {
            summary.sqliteSkipped += 1
            continue
          }
          const snapshotPath = join(tempDir, `${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`)
          const snapshot = await snapshotSqlite(localAbs, snapshotPath, t)
          if (!snapshot.ok) {
            summary.sqliteSkipped += 1
            log(t('data.log.sqliteSnapshotFailed', { path: file.path, reason: snapshot.reason }))
            continue
          }
          try {
            if (existsRemote) {
              await backupRemoteFile(sftp, target, backupTarget, log, t)
              await backupRemoteFile(sftp, `${target}-wal`, posix.join(backupDir, 'data', kind, packageName, `${rel}-wal`), log, t)
              await backupRemoteFile(sftp, `${target}-shm`, posix.join(backupDir, 'data', kind, packageName, `${rel}-shm`), log, t)
            }
            await mkdirp(sftp, posix.dirname(target), t)
            const tmpRemote = `${target}.drw-tmp-${process.pid}`
            await sftp.putFile(snapshot.file, tmpRemote, 0o600)
            await replaceRemoteFile(sftp, tmpRemote, target)
            for (const suffix of ['-wal', '-shm']) {
              await sftp.unlink(`${target}${suffix}`).catch(() => undefined)
            }
            summary.sqliteCopied += 1
            if (existsRemote) summary.overwritten += 1
            else summary.copied += 1
            log(t('data.log.sqliteWritten', { path: file.path, size: snapshot.size }))
          } finally {
            rmSync(snapshotPath, { force: true })
          }
          continue
        }
        if (existsRemote) {
          await backupRemoteFile(sftp, target, backupTarget, log, t)
        }
        await mkdirp(sftp, posix.dirname(target), t)
        const tmpRemote = `${target}.drw-tmp-${process.pid}`
        await sftp.putFile(localAbs, tmpRemote, 0o600)
        await replaceRemoteFile(sftp, tmpRemote, target)
        if (existsRemote) summary.overwritten += 1
        else summary.copied += 1
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        summary.errors.push(`${file.path}: ${message}`)
        log(t('data.log.syncFailed', { path: file.path, message }))
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  return summary
}

async function replaceRemoteFile(
  sftp: Awaited<ReturnType<SshTransport['sftp']>>,
  tmpRemote: string,
  target: string,
): Promise<void> {
  try {
    await sftp.rename(tmpRemote, target)
  } catch (error) {
    const existing = await sftp.stat(target).catch(() => undefined)
    if (existing !== undefined) {
      await sftp.unlink(target).catch(() => undefined)
      await sftp.rename(tmpRemote, target)
      return
    }
    throw error
  }
}
