import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

export type DeepSeekCredentialSource = 'credentials-file' | 'env' | 'dotenv'

export interface ResolvedDeepSeekCredential {
  kind: 'api-key'
  headers: Record<string, string>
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
 * Resolve the local DSH's DeepSeek API key, following the local credentials precedence:
 * `.credentials.yaml` refs → launch env → `$DSH_HOME/.env`.
 * Only API keys are supported; DeepSeek account sign-in is intentionally not used.
 */
export function resolveLocalDeepSeekCredential(localHome: string): ResolvedDeepSeekCredential | undefined {
  let refs: Record<string, unknown> = {}
  const credentialsFile = join(localHome, '.credentials.yaml')
  if (existsSync(credentialsFile)) {
    try {
      const doc = parse(readFileSync(credentialsFile, 'utf8')) as { refs?: Record<string, unknown> }
      refs = doc?.refs ?? {}
    } catch {
      // ignore unreadable credentials file
    }
  }
  const storedKey = typeof refs.DEEPSEEK_API_KEY === 'string' ? refs.DEEPSEEK_API_KEY.trim() : ''
  if (storedKey !== '') {
    return { kind: 'api-key', headers: { 'x-api-key': storedKey }, source: 'credentials-file' }
  }
  const envKey = process.env.DEEPSEEK_API_KEY?.trim() ?? ''
  if (envKey !== '') {
    return { kind: 'api-key', headers: { 'x-api-key': envKey }, source: 'env' }
  }
  const envFile = readEnvFile(join(localHome, '.env'))
  const fileKey = envFile.DEEPSEEK_API_KEY?.trim() ?? ''
  if (fileKey !== '') {
    return { kind: 'api-key', headers: { 'x-api-key': fileKey }, source: 'dotenv' }
  }
  return undefined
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
