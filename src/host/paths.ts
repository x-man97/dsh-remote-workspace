import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { REMOTE_DSH_VERSION, REMOTE_PNPM_VERSION } from '../shared/types.js'

export interface HostPaths {
  dataDir: string
  profileDir: string
  localHome: string
  dshVersion: string
  pnpmVersion: string
}

function readDshVersion(installAnchor: unknown): string | undefined {
  if (typeof installAnchor !== 'string' || installAnchor === '') return undefined
  try {
    const require = createRequire(installAnchor)
    const pkgPath = require.resolve('@deepseek-ai/dsh/package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version
  } catch {
    // not resolvable from this anchor
  }
  return undefined
}

/**
 * Local plugin dirs follow the DSH plugin convention:
 * `<profile>/data/dsh-remote-workspace/`.
 */
export function resolveHostPaths(ctx: { get?: (name: string) => unknown }): HostPaths {
  const profileCtx = ctx.get?.('profileContext') as
    | { dir?: string; home?: string; installAnchor?: string }
    | undefined
  const envHome = process.env.DSH_HOME?.trim() || ''
  const localHome = profileCtx?.home ?? (envHome !== '' ? envHome : join(homedir(), '.dsh'))
  const envProfileDir = process.env.DSH_PROFILE_DIR?.trim() || ''
  const profileDir =
    profileCtx?.dir ?? (envProfileDir !== '' ? envProfileDir : join(localHome, 'profiles', process.env.DSH_PROFILE?.trim() || 'web'))
  const dataDir = join(profileDir, 'data', 'dsh-remote-workspace')
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const envVersion = process.env.DSH_CLIENT_VERSION?.trim() || ''
  const dshVersion = envVersion !== '' ? envVersion : (readDshVersion(profileCtx?.installAnchor) ?? REMOTE_DSH_VERSION)
  return {
    dataDir,
    profileDir,
    localHome,
    dshVersion,
    pnpmVersion: REMOTE_PNPM_VERSION,
  }
}
