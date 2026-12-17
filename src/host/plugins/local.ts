import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

import type { LocalBundleInfo } from '../../shared/types.js'
import { PLUGIN_NAME } from '../../shared/types.js'
import type { HostLocale } from '../i18n.js'
import type { HostPaths } from '../paths.js'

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
    for (const candidate of Object.values(record)) {
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
  }
  return undefined
}

export function localPackageDir(paths: HostPaths, name: string): string | undefined {
  if (name === '' || name.includes('..')) return undefined
  const dir = join(paths.profileDir, 'node_modules', name)
  if (!existsSync(join(dir, 'package.json'))) return undefined
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

function normalizeBundle(raw: Record<string, unknown>, paths: HostPaths, locale: HostLocale): LocalBundleInfo {
  const name = String(raw.name ?? '')
  const meta = (raw.meta ?? {}) as Record<string, unknown>
  const error = raw.error as { code?: string; diagnostic?: string } | undefined
  const dir = localPackageDir(paths, name)
  return {
    name,
    title: pickText(meta.title, locale) ?? name,
    description: pickText(meta.description, locale) ?? (typeof raw.description === 'string' ? raw.description : ''),
    version: typeof raw.version === 'string' ? raw.version : '',
    enabled: raw.enabled === true,
    installed: raw.installed === true,
    availability: typeof raw.availability === 'string' ? raw.availability : 'missing',
    official: raw.official === true,
    removable: raw.removable === true,
    ...(typeof raw.source === 'string' && raw.source !== '' ? { source: raw.source } : {}),
    ...(error === undefined
      ? {}
      : { error: [error.code, error.diagnostic].filter((item) => typeof item === 'string' && item !== '').join(': ') }),
    hasLocalDir: dir !== undefined,
    isSelf: name === PLUGIN_NAME,
  }
}

function fallbackList(paths: HostPaths, locale: HostLocale): LocalBundleInfo[] {
  const manifestPath = join(paths.profileDir, 'package.json')
  if (!existsSync(manifestPath)) return []
  let manifest: { dependencies?: Record<string, string>; dsh?: { profile?: { bundles?: string[] } } }
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest
  } catch {
    return []
  }
  const bundles = new Set(manifest.dsh?.profile?.bundles ?? [])
  const result: LocalBundleInfo[] = []
  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    const dir = localPackageDir(paths, name)
    let version = ''
    let description = ''
    let title = name
    if (dir !== undefined) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
          version?: string
          description?: string
          dsh?: { meta?: Record<string, unknown> }
        }
        version = typeof pkg.version === 'string' ? pkg.version : ''
        description = typeof pkg.description === 'string' ? pkg.description : ''
        const metaTitle = pickText((pkg.dsh?.meta as Record<string, unknown> | undefined)?.title, locale)
        if (metaTitle !== undefined) title = metaTitle
      } catch {
        // ignore
      }
    }
    result.push({
      name,
      title,
      description,
      version,
      enabled: bundles.has(name),
      installed: true,
      availability: dir === undefined ? 'missing' : 'profile',
      official: name.startsWith('@deepseek-ai/'),
      removable: true,
      source: spec,
      hasLocalDir: dir !== undefined,
      isSelf: name === PLUGIN_NAME,
    })
  }
  return result
}

/**
 * Local installable plugins: profile-declared dependencies (installed or present in the profile).
 * Shipped/installation-owned core bundles are intentionally excluded from the remote-install list.
 */
export async function listLocalBundles(
  ctx: { get?: (name: string) => unknown },
  paths: HostPaths,
  locale: HostLocale = 'zh',
): Promise<LocalBundleInfo[]> {
  try {
    const manager = ctx.get?.('pluginManager') as { listBundles?: () => Promise<unknown[]> } | undefined
    if (manager !== undefined && typeof manager.listBundles === 'function') {
      const raw = await manager.listBundles()
      if (Array.isArray(raw)) {
        const bundles = raw
          .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
          .filter((item) => item.installed === true || item.availability === 'profile')
          .map((item) => normalizeBundle(item, paths, locale))
        if (bundles.length > 0) return bundles
      }
    }
  } catch {
    // fall through to manifest-based listing
  }
  return fallbackList(paths, locale)
}
