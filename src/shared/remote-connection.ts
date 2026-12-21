import {
  DEFAULT_REMOTE_CONNECTION_PORT,
  type RemoteConnectionConfig,
  type RemoteConnectionTarget,
} from './types.js'

/** Resolve the effective launch target for a validated remote-connection configuration. */
export function effectiveRemoteConnection(
  config: RemoteConnectionConfig | undefined,
): RemoteConnectionTarget | undefined {
  if (config?.enabled !== true) return undefined
  const bindHost = typeof config.bindHost === 'string' ? config.bindHost.trim() : ''
  if (bindHost === '') return undefined
  const port = config.port ?? DEFAULT_REMOTE_CONNECTION_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const publicHost = typeof config.publicHost === 'string' ? config.publicHost.trim() : ''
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
  return `http://${target.publicHost ?? target.bindHost}:${target.port}`
}
