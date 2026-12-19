import net from 'node:net'

import { ServiceError } from '../errors.js'
import type { Translator } from '../i18n.js'
import type { RemoteChannel, RemoteTransport } from '../transport.js'

export type TunnelChannelOpener = (port: number) => Promise<RemoteChannel>

export function allocateLocalPort(t: Translator): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error(t('tunnel.error.allocatePort')))
      })
    })
  })
}

/** Local loopback listener forwarding TCP to the remote DSH listener over SSH. */
export class Tunnel {
  private server: net.Server | undefined
  private readonly sockets = new Set<net.Socket>()
  private closed = false
  private readonly opener: TunnelChannelOpener
  private readonly t: Translator
  private remotePortValue: number

  constructor(
    readonly localPort: number,
    source: RemoteTransport | TunnelChannelOpener,
    remotePortOrTranslator: number | Translator,
    translator?: Translator,
  ) {
    if (typeof source === 'function') {
      this.opener = source
      this.t = remotePortOrTranslator as Translator
      this.remotePortValue = 0
    } else {
      this.opener = (port) => source.forwardOut('127.0.0.1', port)
      this.t = translator as Translator
      this.remotePortValue = remotePortOrTranslator as number
    }
  }

  get origin(): string {
    return `http://127.0.0.1:${this.localPort}`
  }

  get targetPort(): number {
    return this.remotePortValue
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
        socket.on('error', () => socket.destroy())
        if (this.closed) {
          socket.destroy()
          return
        }
        this.opener(this.remotePortValue)
          .then((channel) => {
            if (socket.destroyed) {
              channel.close()
              return
            }
            socket.pipe(channel)
            channel.pipe(socket)
            const destroyBoth = (): void => {
              if (!socket.destroyed) socket.destroy()
              try {
                channel.close()
              } catch {
                // ignore
              }
            }
            channel.on('error', destroyBoth)
            channel.on('close', destroyBoth)
            socket.on('close', destroyBoth)
          })
          .catch(() => {
            socket.destroy()
          })
      })
      server.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'EADDRINUSE'
            ? new ServiceError('PORT_IN_USE', this.t('tunnel.error.portInUse', { port: this.localPort }))
            : new Error(this.t('tunnel.error.startFailed', { message: error.message })),
        )
      })
      server.listen(this.localPort, '127.0.0.1', () => {
        this.server = server
        resolve()
      })
    })
  }

  /** After a remote runtime restart the listener stays; new connections target the new remote port. */
  setRemotePort(port: number): void {
    this.remotePortValue = port
    for (const socket of this.sockets) socket.destroy()
  }

  close(): Promise<void> {
    this.closed = true
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    const server = this.server
    this.server = undefined
    if (server === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
    })
  }
}
