import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

export type DeepSeekCredentialSource = 'credentials-file' | 'env' | 'dotenv'

export interface ResolvedDeepSeekCredential {
  kind: 'api-key'
  headers: Record<string, string>
  source: DeepSeekCredentialSource
}

export interface ResolvedLocalCredential {
  kind: 'api-key'
  value: string
  source: DeepSeekCredentialSource
}

function readEnvFile(path: string): Record<string, string> {
  const result: Record<string, string> = {}
  if (!existsSync(path)) return result
  try {
    for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line === '' || line.startsWith('#')) continue
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (match === null) continue
      let value = (match[2] ?? '').trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      result[match[1]!] = value
    }
  } catch {
    // ignore unreadable .env
  }
  return result
}

/**
 * Resolve one local credential reference following the local credentials precedence:
 * `.credentials.yaml` refs → launch env → `$DSH_HOME/.env`. Only string API keys are supported.
 */
export function resolveLocalCredentialValue(localHome: string, ref: string): ResolvedLocalCredential | undefined {
  const name = ref.trim()
  if (name === '') return undefined
  const credentialsFile = join(localHome, '.credentials.yaml')
  if (existsSync(credentialsFile)) {
    try {
      const doc = parse(readFileSync(credentialsFile, 'utf8')) as { refs?: Record<string, unknown> }
      const stored = doc?.refs?.[name]
      const value = typeof stored === 'string' ? stored.trim() : ''
      if (value !== '') return { kind: 'api-key', value, source: 'credentials-file' }
    } catch {
      // ignore unreadable credentials file
    }
  }
  const envValue = process.env[name]?.trim() ?? ''
  if (envValue !== '') return { kind: 'api-key', value: envValue, source: 'env' }
  const envFile = readEnvFile(join(localHome, '.env'))
  const fileValue = envFile[name]?.trim() ?? ''
  if (fileValue !== '') return { kind: 'api-key', value: fileValue, source: 'dotenv' }
  return undefined
}

/**
 * Resolve the local DSH's DeepSeek API key, following the local credentials precedence:
 * `.credentials.yaml` refs → launch env → `$DSH_HOME/.env`.
 * Only API keys are supported; DeepSeek account sign-in is intentionally not used.
 */
export function resolveLocalDeepSeekCredential(localHome: string): ResolvedDeepSeekCredential | undefined {
  const resolved = resolveLocalCredentialValue(localHome, 'DEEPSEEK_API_KEY')
  if (resolved === undefined) return undefined
  return { kind: 'api-key', headers: { 'x-api-key': resolved.value }, source: resolved.source }
}

/** Upstream Messages root used by the local DSH (`DEEPSEEK_BASE_URL` or the official endpoint). */
export function resolveLocalDeepSeekUpstream(localHome: string): string {
  const envFile = readEnvFile(join(localHome, '.env'))
  const raw = process.env.DEEPSEEK_BASE_URL?.trim() || envFile.DEEPSEEK_BASE_URL?.trim() || ''
  if (raw !== '') {
    try {
      const parsed = new URL(raw)
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.search === '' &&
        parsed.hash === ''
      ) {
        return raw.replace(/\/+$/, '')
      }
    } catch {
      // fall through to the official endpoint
    }
  }
  return 'https://api.deepseek.com/anthropic'
}
