import {
  DEFAULT_REMOTE_CONNECTION_PORT,
  type RemoteConnectionConfig,
  type RemoteConnectionTarget,
} from './types.js'

/** Remove optional brackets around an IPv6 literal. */
export function stripHostBrackets(host: string): string {
  const trimmed = host.trim()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

/** Format a host for an HTTP URL or DSH trusted-host authority (IPv6 literals need brackets). */
export function formatAuthorityHost(host: string): string {
  const bare = stripHostBrackets(host)
  return bare.includes(':') ? `[${bare}]` : bare
}

/** `host:port` authority with IPv6 bracketed when needed. */
export function formatAuthority(host: string, port: number): string {
  return `${formatAuthorityHost(host)}:${port}`
}

/** Resolve the effective launch target for a validated remote-connection configuration. */
export function effectiveRemoteConnection(
  config: RemoteConnectionConfig | undefined,
): RemoteConnectionTarget | undefined {
  if (config?.enabled !== true) return undefined
  const bindHost = typeof config.bindHost === 'string' ? stripHostBrackets(config.bindHost) : ''
  if (bindHost === '') return undefined
  const port = config.port ?? DEFAULT_REMOTE_CONNECTION_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const publicHost = typeof config.publicHost === 'string' ? stripHostBrackets(config.publicHost) : ''
  return {
    bindHost,
    port,
    ...(publicHost !== '' && publicHost !== bindHost ? { publicHost } : {}),
  }
}

/** Public HTTP origin announced to DSH Web remote-connection clients. */
export function remoteConnectionOrigin(config: RemoteConnectionConfig | undefined): string | undefined {
  const target = effectiveRemoteConnection(config)
  if (target === undefined) return undefined
  return `http://${formatAuthority(target.publicHost ?? target.bindHost, target.port)}`
}
