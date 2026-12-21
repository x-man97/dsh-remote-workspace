import http from 'node:http'
import https from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'

import type { Translator } from '../i18n.js'
import {
  MODEL_PROVIDER_PROXY_PREFIX,
  modelProviderApiKeyRef,
  modelProviderBaseUrl,
  readLocalDefaultModel,
  readLocalModelProviders,
  type LocalModelProvider,
  type ModelProviderDefaultBaseUrls,
} from '../model-providers.js'
import {
  DEEPSEEK_INFERENCE_ORIGIN,
  resolveLocalCredentialValue,
  resolveLocalDeepSeekCredential,
  resolveLocalDeepSeekUpstream,
} from './local-credentials.js'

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
  'x-goog-api-key',
  'api-key',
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

type ProviderAuthHeader = 'authorization' | 'x-api-key' | 'x-goog-api-key' | 'api-key'

/**
 * Follow the credential header the remote DSH actually sent. Built-in catalog routes may omit
 * `api` from the profile and choose each model's protocol from the installed catalog; mirroring
 * that header keeps Bearer, Anthropic and Gemini authentication correct without re-resolving them.
 */
function providerAuthHeader(req: IncomingMessage, api: unknown): ProviderAuthHeader {
  if (req.headers['x-api-key'] !== undefined) return 'x-api-key'
  if (req.headers['x-goog-api-key'] !== undefined) return 'x-goog-api-key'
  if (req.headers['api-key'] !== undefined) return 'api-key'
  if (req.headers.authorization !== undefined) return 'authorization'
  if (api === 'anthropic-messages') return 'x-api-key'
  if (api === 'google-generative-ai') return 'x-goog-api-key'
  if (typeof api === 'string' && api.startsWith('azure-')) return 'api-key'
  return 'authorization'
}

/**
 * Local credential proxy: receives the remote DSH's model requests through the SSH reverse
 * tunnel (path prefix `/deepseek`), replaces the remote placeholder credential with the local
 * machine's real DeepSeek credential (API key or account sign-in), and forwards to the
 * upstream Messages endpoint.
 */
export class LocalCredentialProxy {
  private server: http.Server | undefined
  private readonly sockets = new Set<Duplex>()
  private readonly dshVersion: string | undefined
  private readonly inferenceOrigin: string
  private readonly providerDefaultBaseUrls: ModelProviderDefaultBaseUrls
  port = 0
  hits = 0
  lastPath = ''
  lastStatus = 0
  lastError = ''

  constructor(
    private readonly localHome: string,
    private readonly t: Translator,
    private readonly profileDir?: string,
    options: {
      dshVersion?: string
      inferenceOrigin?: string
      providerDefaultBaseUrls?: ModelProviderDefaultBaseUrls
    } = {},
  ) {
    this.dshVersion = options.dshVersion
    this.inferenceOrigin = options.inferenceOrigin ?? DEEPSEEK_INFERENCE_ORIGIN
    this.providerDefaultBaseUrls = options.providerDefaultBaseUrls ?? {}
  }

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

  private fail(res: ServerResponse, status: number, message: string): void {
    this.lastError = message
    if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: { type: 'credential_proxy_error', message } }))
  }

  private localProviders(): LocalModelProvider[] {
    if (this.profileDir === undefined) return []
    return readLocalModelProviders(join(this.profileDir, 'cordis.patch.yml'), join(this.localHome, 'cordis.patch.yml'))
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const rawUrl = req.url ?? '/'
    const barePrefix = rawUrl === CREDENTIAL_PROXY_PREFIX
    const prefixed = rawUrl.startsWith(`${CREDENTIAL_PROXY_PREFIX}/`) || rawUrl.startsWith(`${CREDENTIAL_PROXY_PREFIX}?`)
    if (barePrefix || prefixed) {
      this.handleDeepSeek(req, res, rawUrl, barePrefix)
      return
    }
    if (
      rawUrl === MODEL_PROVIDER_PROXY_PREFIX ||
      rawUrl.startsWith(`${MODEL_PROVIDER_PROXY_PREFIX}/`) ||
      rawUrl.startsWith(`${MODEL_PROVIDER_PROXY_PREFIX}?`)
    ) {
      this.handleModelProvider(req, res, rawUrl)
      return
    }
    this.fail(res, 404, this.t('credentialProxy.error.unknownPath', { path: rawUrl.slice(0, 80) }))
  }

  private handleDeepSeek(req: IncomingMessage, res: ServerResponse, rawUrl: string, barePrefix: boolean): void {
    const suffix = barePrefix ? '/' : rawUrl.slice(CREDENTIAL_PROXY_PREFIX.length)
    const upstreamBase = resolveLocalDeepSeekUpstream(this.localHome)
    let target: URL
    try {
      target = new URL(joinUpstreamTarget(upstreamBase, suffix))
    } catch {
      this.fail(res, 502, this.t('credentialProxy.error.upstreamUrl', { url: upstreamBase }))
      return
    }
    const preferAccount = this.preferAccountCredential()
    const credential = resolveLocalDeepSeekCredential(this.localHome, {
      ...(preferAccount ? { prefer: 'account' as const } : {}),
      ...(this.dshVersion === undefined ? {} : { clientVersion: this.dshVersion }),
    })
    if (credential === undefined) {
      this.fail(res, 502, this.t('credentialProxy.error.noCredential'))
      return
    }
    if (credential.kind === 'account' && target.origin !== this.inferenceOrigin) {
      this.fail(res, 502, this.t('credentialProxy.error.accountOrigin', { url: upstreamBase }))
      return
    }
    this.lastPath = suffix
    this.forward(req, res, target, credential.headers)
  }

  /** Follow the local DSH's default model route: `deepseek-account` prefers the account sign-in. */
  private preferAccountCredential(): boolean {
    if (this.profileDir === undefined) return false
    const selection = readLocalDefaultModel(join(this.profileDir, 'cordis.patch.yml'), join(this.localHome, 'cordis.patch.yml'))
    return selection?.provider === 'deepseek-account'
  }

  private handleModelProvider(req: IncomingMessage, res: ServerResponse, rawUrl: string): void {
    const afterPrefix = rawUrl.slice(MODEL_PROVIDER_PROXY_PREFIX.length)
    if (!afterPrefix.startsWith('/')) {
      this.fail(res, 404, this.t('credentialProxy.error.unknownPath', { path: rawUrl.slice(0, 80) }))
      return
    }
    const rest = afterPrefix.slice(1)
    const cut = rest.search(/[/?]/)
    const encodedId = cut === -1 ? rest : rest.slice(0, cut)
    const suffixRaw = cut === -1 ? '' : rest.slice(cut)
    let providerId: string
    try {
      providerId = decodeURIComponent(encodedId)
    } catch {
      this.fail(res, 400, this.t('credentialProxy.error.badProviderPath'))
      return
    }
    if (providerId === '') {
      this.fail(res, 404, this.t('credentialProxy.error.unknownPath', { path: rawUrl.slice(0, 80) }))
      return
    }
    const suffix = suffixRaw === '' ? '/' : suffixRaw.startsWith('/') ? suffixRaw : `/${suffixRaw}`
    const provider = this.localProviders().find((item) => item.id === providerId)
    if (provider === undefined) {
      this.fail(res, 404, this.t('credentialProxy.error.unknownProvider', { provider: providerId }))
      return
    }
    const base = modelProviderBaseUrl(provider.config, this.providerDefaultBaseUrls[providerId])
    if (base === undefined) {
      this.fail(
        res,
        502,
        this.t('credentialProxy.error.providerUrl', { provider: providerId, url: String(provider.config.baseURL ?? '') }),
      )
      return
    }
    let target: URL
    try {
      target = new URL(`${base}${suffix}`)
    } catch {
      this.fail(res, 502, this.t('credentialProxy.error.providerUrl', { provider: providerId, url: base }))
      return
    }
    const authHeaders: Record<string, string> = {}
    const ref = modelProviderApiKeyRef(provider)
    if (ref !== undefined) {
      const resolved = resolveLocalCredentialValue(this.localHome, ref)
      if (resolved === undefined) {
        this.fail(res, 502, this.t('credentialProxy.error.noProviderCredential', { provider: providerId, ref }))
        return
      }
      const header = providerAuthHeader(req, provider.config.api)
      if (header === 'authorization') authHeaders.authorization = `Bearer ${resolved.value}`
      else authHeaders[header] = resolved.value
    }
    this.lastPath = `${providerId}${suffix}`
    this.forward(req, res, target, authHeaders)
  }

  private forward(
    req: IncomingMessage,
    res: ServerResponse,
    target: URL,
    authHeaders: Record<string, string>,
  ): void {
    this.hits += 1
    this.lastError = ''
    const headers: http.OutgoingHttpHeaders = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || DROP_REQUEST_HEADERS.has(key.toLowerCase())) continue
      headers[key] = value
    }
    headers.host = target.host
    headers.connection = 'close'
    Object.assign(headers, authHeaders)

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
      if (!res.headersSent) this.fail(res, 502, this.t('credentialProxy.error.upstreamFailed', { message: error.message }))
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
