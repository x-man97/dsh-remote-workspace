import type { RemoteWorkspaceInfo } from '../shared/types.js'

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined
}

/** Final segment of a remote path, accepting both POSIX and Windows separators. */
function pathBasename(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part !== '')
  return parts[parts.length - 1] ?? ''
}

function environmentMainDirectory(record: UnknownRecord, environments: UnknownRecord): string {
  const environmentId = record.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId === '') return ''
  const environment = asRecord(environments[environmentId])
  if (environment === undefined || !Array.isArray(environment.resources)) return ''
  for (const resource of environment.resources) {
    const entry = asRecord(resource)
    if (entry?.kind === 'dir' && typeof entry.path === 'string') return entry.path
  }
  return ''
}

/**
 * Parse the workspace list from DSH's `storages/workspace.json`.
 *
 * DSH 0.4 writes workspace storage version 3, where a workspace names a
 * `defaultEnvironmentId` and its main directory is the first `dir` resource of
 * that environment. DSH 0.3 (version 2) stored `path` directly on the
 * workspace; that shape remains supported for older managed remote runtimes.
 */
export function parseRemoteWorkspaces(raw: string): RemoteWorkspaceInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const root = asRecord(parsed)
  if (root === undefined) return []

  const global = asRecord(root.global)
  const tables = asRecord(root.tables)
  const workspaces = asRecord(tables?.workspaces) ?? {}
  const environments = asRecord(tables?.environments) ?? {}

  const ordered: string[] = []
  const seen = new Set<string>()
  const declared = global?.workspaceIds
  if (Array.isArray(declared)) {
    for (const id of declared) {
      if (typeof id !== 'string' || seen.has(id)) continue
      seen.add(id)
      ordered.push(id)
    }
  }
  for (const id of Object.keys(workspaces)) {
    if (seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }

  const list: RemoteWorkspaceInfo[] = []
  for (const id of ordered) {
    const record = asRecord(workspaces[id])
    if (record === undefined) continue
    const environmentPath = environmentMainDirectory(record, environments)
    const path = environmentPath !== '' ? environmentPath : typeof record.path === 'string' ? record.path : ''
    const title =
      typeof record.title === 'string' && record.title !== ''
        ? record.title
        : (pathBasename(path) || id)
    list.push({
      id,
      title,
      path,
      sessionCount: Array.isArray(record.sessionIds) ? record.sessionIds.length : 0,
      ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {}),
    })
  }
  return list
}
