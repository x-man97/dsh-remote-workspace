import { isIPv4, isIPv6 } from 'node:net'

import { stripHostBrackets } from '../shared/remote-connection.js'
import type { RemoteConnectionConfig } from '../shared/types.js'

export type RemoteConnectionInputError =
  | 'invalid'
  | 'bindRequired'
  | 'bindInvalid'
  | 'bindLoopback'
  | 'publicInvalid'
  | 'portInvalid'

export type NormalizedRemoteConnectionInput =
  | { ok: true; value?: RemoteConnectionConfig }
  | { ok: false; error: RemoteConnectionInputError }

const HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function unusableIPv4(host: string): boolean {
  return host === '0.0.0.0' || host.startsWith('127.') || host.startsWith('169.254.')
}

function unusableIPv6(host: string): boolean {
  const lower = host.toLowerCase()
  if (lower === '::' || lower === '::1' || lower.includes('%')) return true
  // fe80::/10 link-local and ff00::/8 multicast addresses are not usable here.
  return /^fe[89ab][0-9a-f]:/i.test(lower) || /^ff[0-9a-f]{2}:/i.test(lower)
}

function validPublicHost(host: string): boolean {
  if (isIPv4(host)) return !unusableIPv4(host)
  if (isIPv6(host)) return !unusableIPv6(host)
  return host.toLowerCase() !== 'localhost' && HOSTNAME.test(host)
}

/** Whether a literal address can be used as a non-loopback remote listener or advertised IP. */
export function isUsableRemoteHost(host: string): boolean {
  const bare = stripHostBrackets(host)
  if (isIPv4(bare)) return !unusableIPv4(bare)
  if (isIPv6(bare)) return !unusableIPv6(bare)
  return false
}

/**
 * Validate a per-machine remote-connection configuration from the API.
 * Disabled configurations clear the feature; all other fields are ignored while disabled.
 */
export function normalizeRemoteConnectionInput(raw: unknown): NormalizedRemoteConnectionInput {
  if (raw === null || raw === undefined) return { ok: true }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid' }
  const input = raw as Record<string, unknown>
  if (input.enabled !== true) return { ok: true }

  const bindHost = stripHostBrackets(text(input.bindHost))
  if (bindHost === '') return { ok: false, error: 'bindRequired' }
  if (!isIPv4(bindHost) && !isIPv6(bindHost)) return { ok: false, error: 'bindInvalid' }
  if (bindHost.startsWith('127.') || bindHost.toLowerCase() === '::1') {
    return { ok: false, error: 'bindLoopback' }
  }
  if (unusableIPv4(bindHost) || unusableIPv6(bindHost)) return { ok: false, error: 'bindInvalid' }

  let publicHost = stripHostBrackets(text(input.publicHost)).replace(/\.$/u, '')
  if (publicHost !== '' && !validPublicHost(publicHost)) return { ok: false, error: 'publicInvalid' }
  if (publicHost === bindHost) publicHost = ''

  let port: number | undefined
  if (input.port !== undefined && input.port !== null && input.port !== '') {
    if (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      return { ok: false, error: 'portInvalid' }
    }
    port = input.port
  }

  return {
    ok: true,
    value: {
      enabled: true,
      bindHost,
      ...(publicHost === '' ? {} : { publicHost }),
      ...(port === undefined ? {} : { port }),
    },
  }
}
