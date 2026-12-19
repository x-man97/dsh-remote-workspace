import { randomUUID } from 'node:crypto'
import http from 'node:http'

import type { Translator } from '../i18n.js'

export class RemoteApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
    this.name = 'RemoteApiError'
  }
}

interface RpcResponse {
  type?: string
  rpcId?: string
  result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string; details?: unknown } }
}

interface HttpResult {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

function httpRequest(
  t: Translator,
  options: { host: string; port: number; method: string; path: string; headers?: Record<string, string>; body?: string },
  timeoutMs: number,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: options.host,
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        // Never reuse a pooled keep-alive socket: after a tunnel/local-port is closed and reopened,
        // a stale socket would fail the next probe with ECONNRESET.
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        })
        res.on('error', reject)
      },
    )
    req.on('error', (error) =>
      reject(new RemoteApiError('TRANSPORT', t('remoteApi.error.transport', { message: error.message }))),
    )
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(t('remoteApi.error.timeout', { ms: timeoutMs })))
    })
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

/**
 * Client for the remote DSH 0.3 authenticated API, reached through the local tunnel.
 * It exchanges the launch token for a Cookie once, then speaks the Connection RPC envelope.
 */
export class RemoteApi {
  private constructor(
    private readonly localPort: number,
    private cookie: string,
  ) {}

  static async connect(localPort: number, token: string, t: Translator, timeoutMs = 20000): Promise<RemoteApi> {
    const path = `/?token=${encodeURIComponent(token)}`
    const response = await httpRequest(
      t,
      {
        host: '127.0.0.1',
        port: localPort,
        method: 'GET',
        path,
        headers: { host: `127.0.0.1:${localPort}`, accept: 'text/html' },
      },
      timeoutMs,
    )
    const raw = response.headers['set-cookie']
    const cookies = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
      .map((line) => line.split(';', 1)[0]?.trim() ?? '')
      .filter((line) => line !== '')
    if (response.status >= 400 || cookies.length === 0) {
      throw new RemoteApiError('AUTH_FAILED', t('remoteApi.error.tokenExchange', { status: response.status }))
    }
    return new RemoteApi(localPort, cookies.join('; '))
  }

  async rpc<T = unknown>(endpoint: string, args: Record<string, unknown>, t: Translator, timeoutMs = 600000): Promise<T> {
    const rpcId = randomUUID()
    const body = JSON.stringify({
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload: { args },
    })
    const response = await httpRequest(
      t,
      {
        host: '127.0.0.1',
        port: this.localPort,
        method: 'POST',
        path: `/api/${endpoint}`,
        headers: {
          host: `127.0.0.1:${this.localPort}`,
          origin: `http://127.0.0.1:${this.localPort}`,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          cookie: this.cookie,
        },
        body,
      },
      timeoutMs,
    )
    if (response.status === 401 || response.status === 403) {
      throw new RemoteApiError('REMOTE_AUTH', t('remoteApi.error.auth', { status: response.status }))
    }
    if (response.status !== 200) {
      const text = response.body.toString('utf8').slice(0, 400)
      throw new RemoteApiError(
        'REMOTE_HTTP',
        t('remoteApi.error.http', { endpoint, status: response.status, detail: text }),
      )
    }
    let parsed: RpcResponse
    try {
      parsed = JSON.parse(response.body.toString('utf8')) as RpcResponse
    } catch {
      throw new RemoteApiError('REMOTE_PROTOCOL', t('remoteApi.error.nonJson', { endpoint }))
    }
    const result = parsed.result
    if (result === undefined) throw new RemoteApiError('REMOTE_PROTOCOL', t('remoteApi.error.missingResult', { endpoint }))
    if (result.ok === true) return result.value as T
    const code = result.error?.code ?? 'REMOTE_ERROR'
    const message = result.error?.message ?? t('remoteApi.error.defaultMessage')
    throw new RemoteApiError(code, t('remoteApi.error.rpcFailed', { endpoint, message }), result.error?.details)
  }

  listBundles(t: Translator): Promise<any[]> {
    return this.rpc<any[]>('pluginManager/listBundles', {}, t)
  }

  listPlugins(t: Translator): Promise<any[]> {
    return this.rpc<any[]>('pluginManager/listPlugins', {}, t)
  }

  inspect(spec: string, t: Translator): Promise<any> {
    return this.rpc<any>('pluginManager/inspect', { spec }, t, 120000)
  }

  installBundle(spec: string, options: Record<string, unknown>, t: Translator): Promise<any> {
    return this.rpc<any>('pluginManager/installBundle', { spec, options }, t, 900000)
  }

  removeBundle(name: string, t: Translator): Promise<any> {
    return this.rpc<any>('pluginManager/removeBundle', { name }, t, 300000)
  }
}
