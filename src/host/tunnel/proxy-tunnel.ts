import net from 'node:net'
import type { ClientChannel } from 'ssh2'

import type { Translator } from '../i18n.js'
import type { SshTransport } from '../ssh/transport.js'
import { LocalHttpProxy } from './local-proxy.js'

/**
 * Reverse proxy tunnel: a remote loopback port (SSH `forwardIn`) forwards TCP connections
 * back over the SSH connection to a local HTTP proxy running in this process.
 * The remote DSH is started with HTTP(S)_PROXY pointing at that remote port.
 */
export class RemoteProxyTunnel {
  private proxy: LocalHttpProxy | undefined
  private readonly established: number[] = []
  remotePort = 0

  constructor(
    private readonly transport: SshTransport,
    private readonly preferredPort: number,
    private readonly t: Translator,
  ) {}

  get hits(): number {
    return this.proxy?.hits ?? 0
  }

  get recentTargets(): readonly string[] {
    return this.proxy?.lastTargets ?? []
  }

  async start(): Promise<number> {
    const proxy = new LocalHttpProxy(this.t)
    await proxy.start()
    this.proxy = proxy
    const onConnect = (channel: ClientChannel): void => {
      const socket = net.connect(proxy.port, '127.0.0.1')
      socket.once('connect', () => {
        channel.pipe(socket)
        socket.pipe(channel)
      })
      socket.on('error', () => {
        try {
          channel.close()
        } catch {
          // ignore
        }
      })
      channel.on('error', () => socket.destroy())
      channel.on('close', () => socket.destroy())
      socket.on('close', () => {
        try {
          channel.close()
        } catch {
          // ignore
        }
      })
    }
    const candidates: number[] = []
    if (this.preferredPort > 0) candidates.push(this.preferredPort)
    while (candidates.length < 6) {
      const port = 30000 + Math.floor(Math.random() * 25000)
      if (!candidates.includes(port)) candidates.push(port)
    }
    let lastError: unknown
    for (const port of candidates) {
      try {
        const bound = await this.transport.forwardIn('127.0.0.1', port, onConnect)
        this.remotePort = bound > 0 ? bound : port
        this.established.push(this.remotePort)
        return this.remotePort
      } catch (error) {
        lastError = error
      }
    }
    await proxy.close().catch(() => undefined)
    this.proxy = undefined
    throw new Error(
      this.t('proxyTunnel.error.failed', { message: lastError instanceof Error ? lastError.message : String(lastError) }),
    )
  }

  async close(): Promise<void> {
    const proxy = this.proxy
    this.proxy = undefined
    if (proxy !== undefined) await proxy.close().catch(() => undefined)
  }
}
