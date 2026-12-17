import type { LocalBundleInfo, PluginRow, RemoteBundleInfo } from '../../shared/types.js'
import type { HostLocale } from '../i18n.js'

const ZH_KEYS = ['zh', 'zh-CN', 'zh_CN']
const EN_KEYS = ['en', 'en-US', 'en_US']

function pickText(value: unknown, locale: HostLocale = 'zh'): string | undefined {
  if (typeof value === 'string' && value !== '') return value
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = locale === 'zh' ? [...ZH_KEYS, ...EN_KEYS] : [...EN_KEYS, ...ZH_KEYS]
    for (const key of keys) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
  }
  return undefined
}

export function normalizeRemoteBundles(raw: unknown, locale: HostLocale = 'zh'): RemoteBundleInfo[] {
  if (!Array.isArray(raw)) return []
  const result: RemoteBundleInfo[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (!(record.installed === true || record.availability === 'profile')) continue
    const meta = (record.meta ?? {}) as Record<string, unknown>
    const error = record.error as { code?: string; diagnostic?: string } | undefined
    result.push({
      name: String(record.name ?? ''),
      ...(typeof record.version === 'string' ? { version: record.version } : {}),
      enabled: record.enabled === true,
      installed: record.installed === true,
      description: pickText(meta.description, locale) ?? (typeof record.description === 'string' ? record.description : ''),
      ...(error === undefined
        ? {}
        : { error: [error.code, error.diagnostic].filter((v) => typeof v === 'string' && v !== '').join(': ') }),
      official: record.official === true,
      removable: record.removable === true,
    })
  }
  return result
}

export function buildPluginRows(local: LocalBundleInfo[], remote: RemoteBundleInfo[]): PluginRow[] {
  const remoteByName = new Map(remote.map((item) => [item.name, item]))
  const rows: PluginRow[] = []
  const seen = new Set<string>()
  for (const item of local) {
    seen.add(item.name)
    const remoteItem = remoteByName.get(item.name)
    let status: PluginRow['status']
    if (item.isSelf) status = 'self'
    else if (remoteItem === undefined) status = 'not-installed'
    else if (remoteItem.error !== undefined) status = 'error'
    else if (!remoteItem.enabled) status = 'disabled'
    else if (remoteItem.version !== undefined && item.version !== '' && remoteItem.version !== item.version) {
      status = 'version-mismatch'
    } else status = 'installed'
    rows.push({
      name: item.name,
      title: item.title,
      description: item.description,
      local: item,
      ...(remoteItem === undefined ? {} : { remote: remoteItem }),
      status,
    })
  }
  for (const remoteItem of remote) {
    if (seen.has(remoteItem.name)) continue
    rows.push({
      name: remoteItem.name,
      title: remoteItem.name,
      description: remoteItem.description ?? '',
      remote: remoteItem,
      status: 'remote-only',
    })
  }
  rows.sort((a, b) => {
    const order: Record<string, number> = {
      'not-installed': 0,
      'version-mismatch': 1,
      disabled: 2,
      error: 3,
      installed: 4,
      self: 5,
      'remote-only': 6,
    }
    const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9)
    return diff !== 0 ? diff : a.name.localeCompare(b.name)
  })
  return rows
}
