import http from 'node:http'
import net from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import type { Translator } from '../i18n.js'

/**
 * Minimal local HTTP proxy used by the SSH reverse tunnel: lets the remote DSH's pnpm/npm
 * (and its own fetch policy) reach the network the local machine can see.
 * Supports CONNECT (HTTPS) and plain absolute-URI HTTP proxy requests; no auth.
 */
export class LocalHttpProxy {
  private server: http.Server | undefined
  private readonly sockets = new Set<Duplex>()
  port = 0
  hits = 0
  lastTargets: string[] = []

  constructor(private readonly t: Translator) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handleRequest(req, res)
      })
      server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        this.handleConnect(req, socket, head)
      })
      server.on('connection', (socket: Duplex) => {
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
        socket.on('error', () => undefined)
      })
      server.on('clientError', (_error: Error, socket: Duplex) => {
        try {
          socket.destroy()
        } catch {
          // ignore
        }
      })
      server.once('error', (error) => reject(new Error(this.t('proxy.error.startFailed', { message: error.message }))))
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        this.port = typeof address === 'object' && address !== null ? address.port : 0
        this.server = server
        resolve()
      })
    })
  }

  private note(target: string): void {
    this.hits += 1
    this.lastTargets.push(target)
    if (this.lastTargets.length > 30) this.lastTargets.shift()
  }

  private handleConnect(req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    const raw = String(req.url ?? '')
    const sep = raw.lastIndexOf(':')
    const host = sep > 0 ? raw.slice(0, sep).replace(/^\[|\]$/g, '') : raw
    const port = sep > 0 ? Number(raw.slice(sep + 1)) || 443 : 443
    this.note(`CONNECT ${host}:${port}`)
    const upstream = net.connect(port, host, () => {
      this.note(`CONNECT-OK ${host}:${port}`)
      try {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      } catch {
        upstream.destroy()
        return
      }
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => {
      this.note(`CONNECT-ERR ${host}:${port}`)
      try {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      } catch {
        // ignore
      }
      clientSocket.destroy()
    })
    clientSocket.on('error', () => upstream.destroy())
    clientSocket.on('close', () => upstream.destroy())
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    let target: URL
    try {
      target = new URL(String(req.url ?? ''))
    } catch {
      res.writeHead(400)
      res.end('bad proxy request')
      return
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400)
      res.end('only absolute http:// proxy requests are supported')
      return
    }
    this.note(`${req.method ?? 'GET'} ${target.href}`)
    const headers: http.OutgoingHttpHeaders = { ...req.headers }
    delete headers['proxy-connection']
    headers.host = target.host
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port) || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
      },
      (incoming) => {
        res.writeHead(incoming.statusCode ?? 502, incoming.headers)
        incoming.pipe(res)
      },
    )
    upstream.on('error', () => {
      this.note(`HTTP-ERR ${target.host}`)
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  }

  close(): Promise<void> {
    for (const socket of this.sockets) {
      try {
        socket.destroy()
      } catch {
        // ignore
      }
    }
    this.sockets.clear()
    const server = this.server
    this.server = undefined
    if (server === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
      setTimeout(resolve, 500)
    })
  }
}
