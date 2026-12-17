import net from 'node:net'
import type { ClientChannel } from 'ssh2'

import type { Translator } from '../i18n.js'
import type { SshTransport } from '../ssh/transport.js'

/**
 * Generic SSH reverse forward: a remote loopback port (SSH `forwardIn`) forwards TCP
 * connections back over the SSH connection to a local loopback target port.
 */
export class ReverseForward {
  private readonly channels = new Set<ClientChannel>()
  private readonly sockets = new Set<net.Socket>()
  private bound = false
  remotePort = 0

  constructor(
    private readonly transport: SshTransport,
    private readonly preferredPort: number,
    private readonly t: Translator,
  ) {}

  async start(localTargetPort: number): Promise<number> {
    const onConnect = (channel: ClientChannel): void => {
      this.channels.add(channel)
      const socket = net.connect(localTargetPort, '127.0.0.1')
      this.sockets.add(socket)
      const cleanup = (): void => {
        this.channels.delete(channel)
        this.sockets.delete(socket)
        if (!socket.destroyed) socket.destroy()
        try {
          channel.close()
        } catch {
          // ignore
        }
      }
      socket.once('connect', () => {
        channel.pipe(socket)
        socket.pipe(channel)
      })
      socket.on('error', cleanup)
      channel.on('error', cleanup)
      channel.on('close', cleanup)
      socket.on('close', cleanup)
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
        this.bound = true
        return this.remotePort
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(
      this.t('credentialProxy.error.reverseFailed', {
        message: lastError instanceof Error ? lastError.message : String(lastError),
      }),
    )
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    for (const channel of this.channels) {
      try {
        channel.close()
      } catch {
        // ignore
      }
    }
    this.channels.clear()
    const wasBound = this.bound
    this.bound = false
    if (wasBound && !this.transport.isClosed) {
      await this.transport.unforwardIn('127.0.0.1', this.remotePort).catch(() => undefined)
    }
  }
}
