import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

export type DeepSeekCredentialSource = 'credentials-file' | 'env' | 'dotenv' | 'account'

/** Official inference origin that accepts DeepSeek account sign-in tokens (and API keys). */
export const DEEPSEEK_INFERENCE_ORIGIN = 'https://api.deepseek.com'

const ACCOUNT_GRANT_KEY = 'deepseek-account-platform/default'

export interface ResolvedDeepSeekCredential {
  kind: 'api-key' | 'account'
  headers: Record<string, string>
  source: DeepSeekCredentialSource
}

export interface ResolvedLocalCredential {
  kind: 'api-key'
  value: string
  source: 'credentials-file' | 'env' | 'dotenv'
}

export interface ResolvedDeepSeekAccount {
  token: string
  issuer: string
}

export interface ResolveDeepSeekCredentialOptions {
  /** Which local sign-in to prefer when both an API key and an account sign-in are stored. */
  prefer?: 'api-key' | 'account'
  /** Local DSH version sent as `x-client-version` on account-authenticated requests. */
  clientVersion?: string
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
 * Resolve the local DSH's DeepSeek account sign-in from the `deepseek-account-platform/default`
 * grant record in `.credentials.yaml`. Mirrors the account service's guards: mock tokens and
 * loopback issuers never reach the production inference origin.
 */
export function resolveLocalDeepSeekAccount(localHome: string): ResolvedDeepSeekAccount | undefined {
  const credentialsFile = join(localHome, '.credentials.yaml')
  if (!existsSync(credentialsFile)) return undefined
  try {
    const doc = parse(readFileSync(credentialsFile, 'utf8')) as { records?: Record<string, unknown> }
    const record = doc?.records?.[ACCOUNT_GRANT_KEY] as { kind?: unknown; payload?: unknown } | undefined
    if (record === undefined || record === null || typeof record !== 'object' || record.kind !== 'grant') return undefined
    const payload = record.payload as { version?: unknown; token?: unknown; issuer?: unknown } | undefined
    if (payload === undefined || payload === null || payload.version !== 1) return undefined
    const token = typeof payload.token === 'string' ? payload.token.trim() : ''
    const issuer = typeof payload.issuer === 'string' ? payload.issuer.trim() : ''
    if (token === '' || token.startsWith('dsh_mock_') || issuer === '') return undefined
    let issuerUrl: URL
    try {
      issuerUrl = new URL(issuer)
    } catch {
      return undefined
    }
    if (issuerUrl.protocol !== 'https:' && issuerUrl.protocol !== 'http:') return undefined
    if (['localhost', '127.0.0.1', '[::1]'].includes(issuerUrl.hostname)) return undefined
    return { token, issuer }
  } catch {
    return undefined
  }
}

/**
 * Resolve the local DSH's DeepSeek credential: API key (`DEEPSEEK_API_KEY` ref, following
 * `.credentials.yaml` refs → launch env → `$DSH_HOME/.env`) or the local DeepSeek account
 * sign-in record. The preferred kind wins when both exist; otherwise the other is the fallback.
 */
export function resolveLocalDeepSeekCredential(
  localHome: string,
  options: ResolveDeepSeekCredentialOptions = {},
): ResolvedDeepSeekCredential | undefined {
  const apiKey = (): ResolvedDeepSeekCredential | undefined => {
    const resolved = resolveLocalCredentialValue(localHome, 'DEEPSEEK_API_KEY')
    return resolved === undefined
      ? undefined
      : { kind: 'api-key', headers: { 'x-api-key': resolved.value }, source: resolved.source }
  }
  const account = (): ResolvedDeepSeekCredential | undefined => {
    const resolved = resolveLocalDeepSeekAccount(localHome)
    if (resolved === undefined) return undefined
    const headers: Record<string, string> = {
      'x-dsh-auth-token': resolved.token,
      'x-client-platform': 'web',
    }
    const version = options.clientVersion?.trim() ?? ''
    if (version !== '') headers['x-client-version'] = version
    return { kind: 'account', headers, source: 'account' }
  }
  return options.prefer === 'account' ? (account() ?? apiKey()) : (apiKey() ?? account())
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
