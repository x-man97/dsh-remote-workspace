import http from 'node:http'
import https from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import type { Translator } from '../i18n.js'
import { resolveLocalDeepSeekCredential, resolveLocalDeepSeekUpstream } from './local-credentials.js'

/** Path prefix the remote runtime's `DEEPSEEK_BASE_URL` points at through the SSH reverse tunnel. */
export const CREDENTIAL_PROXY_PREFIX = '/deepseek'

export function credentialProxyBaseUrl(remotePort: number): string {
  return `http://127.0.0.1:${remotePort}${CREDENTIAL_PROXY_PREFIX}`
}

/**
 * Join the local upstream base with the remote request suffix. The remote runtime always
 * requests under `/v1/...` (it appends `/v1` to our `/deepseek` prefix); a local baseURL
 * that already ends with `/v1` must not receive a duplicated segment.
 */
function joinUpstreamTarget(upstreamBase: string, suffix: string): string {
  const base = upstreamBase.replace(/\/+$/u, '')
  let tail = suffix.startsWith('/') ? suffix : `/${suffix}`
  try {
    const baseUrl = new URL(base)
    const basePath = baseUrl.pathname.replace(/\/+$/u, '')
    if (
      basePath.endsWith('/v1') &&
      (tail === '/v1' || tail.startsWith('/v1/') || tail.startsWith('/v1?'))
    ) {
      tail = tail.slice('/v1'.length) || '/'
    }
  } catch {
    // keep the raw join; the caller reports the invalid URL
  }
  return `${base}${tail}`
}

const DROP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'accept-encoding',
  // placeholder credentials from the remote runtime — always replaced locally
  'x-api-key',
  'authorization',
  'x-dsh-auth-token',
  'x-client-platform',
  'x-client-version',
])

const DROP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * Local credential proxy: receives the remote DSH's model requests through the SSH reverse
 * tunnel (path prefix `/deepseek`), replaces the remote placeholder credential with the local
 * machine's real DeepSeek credential, and forwards to the upstream Messages endpoint.
 */
export class LocalCredentialProxy {
  private server: http.Server | undefined
  private readonly sockets = new Set<Duplex>()
  port = 0
  hits = 0
  lastPath = ''
  lastStatus = 0
  lastError = ''

  constructor(
    private readonly localHome: string,
    private readonly t: Translator,
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handle(req, res)
      })
      server.on('connection', (socket: Duplex) => {
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
        socket.on('error', () => socket.destroy())
      })
      server.on('clientError', (_error: Error, socket: Duplex) => {
        try {
          socket.destroy()
        } catch {
          // ignore
        }
      })
      server.once('error', (error) => reject(new Error(this.t('credentialProxy.error.startFailed', { message: error.message }))))
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        this.port = typeof address === 'object' && address !== null ? address.port : 0
        this.server = server
        resolve()
      })
    })
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const fail = (status: number, message: string): void => {
      this.lastError = message
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { type: 'credential_proxy_error', message } }))
    }
    const rawUrl = req.url ?? '/'
    const barePrefix = rawUrl === CREDENTIAL_PROXY_PREFIX
    const prefixed = rawUrl.startsWith(`${CREDENTIAL_PROXY_PREFIX}/`) || rawUrl.startsWith(`${CREDENTIAL_PROXY_PREFIX}?`)
    if (!barePrefix && !prefixed) {
      fail(404, this.t('credentialProxy.error.unknownPath', { path: rawUrl.slice(0, 80) }))
      return
    }
    const suffix = barePrefix ? '/' : rawUrl.slice(CREDENTIAL_PROXY_PREFIX.length)
    const upstreamBase = resolveLocalDeepSeekUpstream(this.localHome)
    let target: URL
    try {
      target = new URL(joinUpstreamTarget(upstreamBase, suffix))
    } catch {
      fail(502, this.t('credentialProxy.error.upstreamUrl', { url: upstreamBase }))
      return
    }
    const credential = resolveLocalDeepSeekCredential(this.localHome)
    if (credential === undefined) {
      fail(502, this.t('credentialProxy.error.noCredential'))
      return
    }

    this.hits += 1
    this.lastPath = suffix
    this.lastError = ''
    const headers: http.OutgoingHttpHeaders = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || DROP_REQUEST_HEADERS.has(key.toLowerCase())) continue
      headers[key] = value
    }
    headers.host = target.host
    headers.connection = 'close'
    Object.assign(headers, credential.headers)

    const client = target.protocol === 'https:' ? https : http
    const upstreamReq = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : Number(target.port) || undefined,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
      },
      (upstreamRes: IncomingMessage) => {
        this.lastStatus = upstreamRes.statusCode ?? 0
        const outHeaders: http.OutgoingHttpHeaders = {}
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined || DROP_RESPONSE_HEADERS.has(key.toLowerCase())) continue
          outHeaders[key] = value
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(res)
        upstreamRes.on('error', () => res.destroy())
      },
    )
    upstreamReq.on('error', (error: Error) => {
      if (!res.headersSent) fail(502, this.t('credentialProxy.error.upstreamFailed', { message: error.message }))
      else {
        this.lastError = error.message
        res.destroy()
      }
    })
    req.on('aborted', () => upstreamReq.destroy())
    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy()
    })
    req.pipe(upstreamReq)
  }

  close(): Promise<void> {
    const server = this.server
    this.server = undefined
    for (const socket of this.sockets) {
      try {
        socket.destroy()
      } catch {
        // ignore
      }
    }
    this.sockets.clear()
    if (server === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 500)
      timer.unref?.()
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
