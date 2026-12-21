import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { isMap, parseDocument, stringify, type Document, type YAMLMap } from 'yaml'

import type { CredentialMode } from '../shared/types.js'
import { resolveLocalCredentialValue } from './credential/local-credentials.js'
import type { Translator } from './i18n.js'
import type { RemotePaths } from './runtime/manager.js'
import { mkdirp, replaceRemote, sequenceOf, YAML_OPTIONS } from './sync/config.js'
import type { RemoteTransport } from './transport.js'

export const MODEL_PROVIDER_ROW_ID = 'llm-pi-ai'
export const MODEL_PROVIDER_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai'
export const MODEL_PROVIDER_PROXY_PREFIX = '/providers'

const SYNC_STATE_FILE = 'model-providers.json'

export interface LocalModelProvider {
  id: string
  config: Record<string, unknown>
}

/** Fixed endpoints shipped by the local DSH's installed provider catalog, keyed by route id. */
export type ModelProviderDefaultBaseUrls = Readonly<Record<string, string>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeRead(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function parsePatchItems(text: string): unknown[] {
  if (text.trim() === '') return []
  const doc = parseDocument(text, YAML_OPTIONS)
  if (doc.errors.length > 0) return []
  const value = doc.toJS()
  return Array.isArray(value) ? value : []
}

function collectProviderRows(items: unknown[], into: Map<string, Record<string, unknown>>): void {
  const visitRow = (row: unknown): void => {
    if (!isRecord(row)) return
    const config = isRecord(row.config) ? row.config : undefined
    if (config === undefined) return
    if (row.id === MODEL_PROVIDER_ROW_ID && isRecord(config.providers)) {
      for (const [id, raw] of Object.entries(config.providers)) {
        if (id !== '' && isRecord(raw)) into.set(id, raw)
      }
    }
    if (row.name === `${MODEL_PROVIDER_PLUGIN}/provider` && typeof config.provider === 'string' && config.provider !== '') {
      const { provider, ...rest } = config
      into.set(provider, rest)
    }
  }
  for (const item of items) {
    if (!isRecord(item)) continue
    if (Array.isArray(item.insert)) {
      for (const row of item.insert) visitRow(row)
    }
    visitRow(item)
  }
}

/**
 * Read the local DSH's third-party model providers (`llm-pi-ai`).
 * Profile patch providers are read first; deployment provider rows from the home patch override by id.
 */
export function readLocalModelProviders(profilePatchPath: string, homePatchPath?: string): LocalModelProvider[] {
  const providers = new Map<string, Record<string, unknown>>()
  const profileText = safeRead(profilePatchPath)
  if (profileText !== undefined) collectProviderRows(parsePatchItems(profileText), providers)
  if (homePatchPath !== undefined) {
    const homeText = safeRead(homePatchPath)
    if (homeText !== undefined) collectProviderRows(parsePatchItems(homeText), providers)
  }
  return [...providers.entries()].map(([id, config]) => ({ id, config }))
}

export interface LocalDefaultModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Local DeepSeek provider ids map onto the remote route that holds the injected credential. */
export function remoteDefaultModelProvider(provider: string): string {
  return provider === 'deepseek-account' ? 'deepseek-official' : provider
}

function collectDefaultModelRows(items: unknown[], into: { value?: LocalDefaultModel }): void {
  const visitRow = (row: unknown): void => {
    if (!isRecord(row) || row.id !== 'agent-default-model') return
    const config = isRecord(row.config) ? row.config : undefined
    if (config === undefined) return
    const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
    const model = typeof config.model === 'string' ? config.model.trim() : ''
    if (provider === '' || model === '') return
    const reasoningEffort =
      typeof config.reasoningEffort === 'string' && config.reasoningEffort.trim() !== ''
        ? config.reasoningEffort.trim()
        : undefined
    into.value = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
  }
  for (const item of items) {
    if (!isRecord(item)) continue
    if (Array.isArray(item.insert)) {
      for (const row of item.insert) visitRow(row)
    }
    visitRow(item)
  }
}

/**
 * Read the local DSH's default model selection (`agent-default-model` row).
 * Profile patch rows come first; deployment rows from the home patch override by row id.
 */
export function readLocalDefaultModel(profilePatchPath: string, homePatchPath?: string): LocalDefaultModel | undefined {
  const collected: { value?: LocalDefaultModel } = {}
  const profileText = safeRead(profilePatchPath)
  if (profileText !== undefined) collectDefaultModelRows(parsePatchItems(profileText), collected)
  if (homePatchPath !== undefined) {
    const homeText = safeRead(homePatchPath)
    if (homeText !== undefined) collectDefaultModelRows(parsePatchItems(homeText), collected)
  }
  return collected.value
}

function normalizeModelProviderBaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return trimmed.replace(/\/+$/u, '')
  } catch {
    return undefined
  }
}

/**
 * Read the fixed default endpoints from the local DSH's `llm.listConfigurableProviders()` directory.
 * Built-in routes such as `qwen-token-plan-individual-cn` omit `baseURL` from `cordis.patch.yml`
 * because DSH resolves the endpoint from its installed catalog; the proxy must use the same default.
 */
export function modelProviderDefaultBaseUrls(entries: unknown): ModelProviderDefaultBaseUrls {
  if (!Array.isArray(entries)) return {}
  const result: Record<string, string> = {}
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.provider !== 'string' || entry.provider === '') continue
    const baseURL = normalizeModelProviderBaseUrl(entry.defaultBaseURL)
    if (baseURL !== undefined) result[entry.provider] = baseURL
  }
  return result
}

/**
 * Effective endpoint for a local third-party provider: the explicit profile value wins; otherwise
 * fall back to the endpoint of the installed catalog route the local DSH itself uses.
 */
export function modelProviderBaseUrl(
  config: Record<string, unknown>,
  defaultBaseURL?: string,
): string | undefined {
  const raw = config.baseURL
  if (raw !== undefined) {
    if (typeof raw !== 'string') return undefined
    if (raw.trim() !== '') return normalizeModelProviderBaseUrl(raw)
  }
  return normalizeModelProviderBaseUrl(defaultBaseURL)
}

export function modelProviderApiKeyRef(provider: LocalModelProvider): string | undefined {
  const ref = provider.config.apiKeyEnv
  return typeof ref === 'string' && ref.trim() !== '' ? ref.trim() : undefined
}

export function isProxyableModelProvider(
  provider: LocalModelProvider,
  defaultBaseURLs?: ModelProviderDefaultBaseUrls,
): boolean {
  return modelProviderBaseUrl(provider.config, defaultBaseURLs?.[provider.id]) !== undefined
}

export function providerProxyBaseUrl(proxyOrigin: string, providerId: string): string {
  return `${proxyOrigin.replace(/\/+$/u, '')}${MODEL_PROVIDER_PROXY_PREFIX}/${encodeURIComponent(providerId)}`
}

/** Real provider keys injected into the remote process environment in local-env mode (never written to disk). */
export function localEnvProviderEnv(providers: LocalModelProvider[], localHome: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const provider of providers) {
    const ref = modelProviderApiKeyRef(provider)
    if (ref === undefined || env[ref] !== undefined) continue
    const resolved = resolveLocalCredentialValue(localHome, ref)
    if (resolved !== undefined) env[ref] = resolved.value
  }
  return env
}

/** Placeholder keys injected into the remote process environment in local-proxy mode. */
export function proxyProviderEnv(
  providers: LocalModelProvider[],
  placeholderToken: string,
  defaultBaseURLs?: ModelProviderDefaultBaseUrls,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const provider of providers) {
    if (!isProxyableModelProvider(provider, defaultBaseURLs)) continue
    const ref = modelProviderApiKeyRef(provider)
    if (ref !== undefined) env[ref] = placeholderToken
  }
  return env
}

export function remoteProviderConfig(
  provider: LocalModelProvider,
  mode: 'local-env' | 'local-proxy',
  proxyOrigin?: string,
  defaultBaseURL?: string,
): Record<string, unknown> | undefined {
  if (mode === 'local-env') return provider.config
  if (
    proxyOrigin === undefined ||
    modelProviderBaseUrl(provider.config, defaultBaseURL) === undefined
  ) {
    return undefined
  }
  return { ...provider.config, baseURL: providerProxyBaseUrl(proxyOrigin, provider.id) }
}

export interface ModelProviderSyncOptions {
  mode: CredentialMode
  providers: LocalModelProvider[]
  /** Local default model selection mirrored into the remote profile (local-env / local-proxy only). */
  defaultModel?: LocalDefaultModel
  /** Local proxy origin (`http://127.0.0.1:<remotePort>`) used to rewrite provider baseURLs in local-proxy mode. */
  proxyOrigin?: string
  /** Fixed built-in endpoints resolved by the local DSH's installed provider catalog. */
  providerDefaultBaseUrls?: ModelProviderDefaultBaseUrls
  log: (line: string) => void
  t: Translator
}

export interface ModelProviderSyncResult {
  changed: boolean
  proxied: string[]
  injected: string[]
  skipped: string[]
  restored: boolean
}

interface SyncState {
  /** Provider ids injected by this plugin, mapped to the remote's own provider config before injection (null = added). */
  injected: Record<string, unknown | null>
  /** Remote `agent-default-model` config before this plugin overrode it (null = the remote patch had no such row). */
  defaultModel?: { config: Record<string, unknown> | null }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

async function readSyncState(transport: RemoteTransport, statePath: string): Promise<SyncState> {
  try {
    const sftp = await transport.sftp()
    const raw = JSON.parse((await sftp.readFile(statePath)).toString('utf8')) as {
      injected?: unknown
      defaultModel?: unknown
    }
    if (isRecord(raw.injected)) {
      const state: SyncState = { injected: raw.injected as Record<string, unknown | null> }
      if (isRecord(raw.defaultModel)) {
        const backup = raw.defaultModel.config
        if (backup === null) state.defaultModel = { config: null }
        else if (isRecord(backup)) state.defaultModel = { config: backup }
      }
      return state
    }
  } catch {
    // missing or unreadable state means nothing was injected before
  }
  return { injected: {} }
}

function nodeFromValue(doc: Document, value: unknown): never {
  const parsed = parseDocument(stringify(value, YAML_OPTIONS), YAML_OPTIONS)
  return parsed.contents as never
}

function providersOfRow(doc: Document, row: YAMLMap): { config: Record<string, unknown>; providers: Record<string, unknown> } {
  const configNode = row.get('config')
  let config: Record<string, unknown> = {}
  if (configNode !== undefined && configNode !== null) {
    const js = (configNode as any).toJS?.(doc) as unknown
    if (isRecord(js)) config = js
  }
  return { config, providers: isRecord(config.providers) ? { ...config.providers } : {} }
}

/**
 * Merge the local third-party model providers into the remote managed profile's `llm-pi-ai` settings row.
 * Previously injected providers are restored/removed using the per-root state file before applying new ones.
 */
export async function syncRemoteModelProviders(
  transport: RemoteTransport,
  paths: RemotePaths,
  options: ModelProviderSyncOptions,
): Promise<ModelProviderSyncResult> {
  const sftp = await transport.sftp()
  const statePath = posix.join(paths.runDir, SYNC_STATE_FILE)
  const previous = await readSyncState(transport, statePath)
  const previousIds = Object.keys(previous.injected)

  const target: Record<string, unknown> = {}
  const proxied: string[] = []
  const injected: string[] = []
  const skipped: string[] = []
  if (options.mode === 'local-env') {
    for (const provider of options.providers) {
      const config = remoteProviderConfig(provider, 'local-env')
      if (config === undefined) continue
      target[provider.id] = config
      injected.push(provider.id)
    }
  } else if (options.mode === 'local-proxy') {
    for (const provider of options.providers) {
      const config = remoteProviderConfig(
        provider,
        'local-proxy',
        options.proxyOrigin,
        options.providerDefaultBaseUrls?.[provider.id],
      )
      if (config === undefined) {
        skipped.push(provider.id)
        continue
      }
      target[provider.id] = config
      proxied.push(provider.id)
    }
  }

  const desiredDefault = options.mode === 'remote-native' ? undefined : options.defaultModel
  if (
    previousIds.length === 0 &&
    Object.keys(target).length === 0 &&
    previous.defaultModel === undefined &&
    desiredDefault === undefined
  ) {
    if (skipped.length > 0) {
      options.log(
        options.t('model.log.skipped', { count: skipped.length, providers: skipped.join(', ') }),
      )
    }
    return { changed: false, proxied, injected, skipped, restored: false }
  }

  const remotePatch = posix.join(paths.profileDir, 'cordis.patch.yml')
  let remoteText = ''
  let remoteExists = false
  try {
    remoteText = (await sftp.readFile(remotePatch)).toString('utf8')
    remoteExists = true
  } catch {
    remoteExists = false
  }
  const doc = parseDocument(remoteExists && remoteText.trim() !== '' ? remoteText : '[]\n', YAML_OPTIONS)
  if (doc.errors.length > 0) {
    throw new Error(options.t('config.error.remoteParse', { message: doc.errors[0]?.message ?? '' }))
  }
  const seq = sequenceOf(doc)
  let row: YAMLMap | undefined
  let defaultRow: YAMLMap | undefined
  for (const item of seq.items) {
    if (!isMap(item)) continue
    const id = item.get('id')
    if (id === MODEL_PROVIDER_ROW_ID) row = item
    else if (id === 'agent-default-model') defaultRow = item
  }

  let existingConfig: Record<string, unknown> = {}
  let remoteProviders: Record<string, unknown> = {}
  if (row !== undefined) {
    const parsed = providersOfRow(doc, row)
    existingConfig = parsed.config
    remoteProviders = parsed.providers
  }

  let restored = false
  for (const id of previousIds) {
    const backup = previous.injected[id]
    if (backup === null || backup === undefined) {
      if (Object.prototype.hasOwnProperty.call(remoteProviders, id)) {
        delete remoteProviders[id]
        restored = true
      }
    } else if (isRecord(backup)) {
      remoteProviders[id] = backup
      restored = true
    }
  }

  const nextBackup: Record<string, unknown | null> = {}
  const merged: Record<string, unknown> = { ...remoteProviders }
  for (const [id, config] of Object.entries(target)) {
    nextBackup[id] = Object.prototype.hasOwnProperty.call(remoteProviders, id) ? remoteProviders[id] : null
    merged[id] = config
  }

  // Mirror the local default model selection into the remote profile. A previous injection is
  // undone first so the saved backup always reflects the remote's own row.
  let defaultRestored = false
  let nextDefaultState: SyncState['defaultModel']
  let originalDefault: Record<string, unknown> | null
  if (previous.defaultModel !== undefined) {
    originalDefault = previous.defaultModel.config
    if (defaultRow !== undefined) {
      if (originalDefault === null) {
        seq.items = seq.items.filter((item) => item !== defaultRow)
        defaultRow = undefined
      } else {
        defaultRow.set('config', nodeFromValue(doc, originalDefault))
      }
      defaultRestored = true
    }
  } else if (defaultRow !== undefined) {
    const configNode = defaultRow.get('config')
    const js = configNode !== undefined && configNode !== null ? (configNode as any).toJS?.(doc) : undefined
    originalDefault = isRecord(js) ? js : null
  } else {
    originalDefault = null
  }
  if (desiredDefault !== undefined) {
    const defaultConfig: Record<string, unknown> = {
      provider: remoteDefaultModelProvider(desiredDefault.provider),
      model: desiredDefault.model,
      ...(desiredDefault.reasoningEffort === undefined ? {} : { reasoningEffort: desiredDefault.reasoningEffort }),
    }
    if (defaultRow === undefined) {
      seq.items.push(nodeFromValue(doc, { id: 'agent-default-model', config: defaultConfig }))
    } else {
      defaultRow.set('config', nodeFromValue(doc, defaultConfig))
    }
    nextDefaultState = { config: originalDefault }
  }

  let patchChanged = false
  const hasTargets = Object.keys(target).length > 0
  if (row === undefined && hasTargets) {
    seq.items.push(nodeFromValue(doc, { id: MODEL_PROVIDER_ROW_ID, config: { providers: merged } }))
  } else if (row !== undefined) {
    row.set('config', nodeFromValue(doc, { ...existingConfig, providers: merged }))
  }
  if (row !== undefined || hasTargets || previous.defaultModel !== undefined || desiredDefault !== undefined) {
    let nextText: string
    try {
      nextText = doc.toString()
    } catch (error) {
      throw new Error(options.t('config.error.serialize', { message: error instanceof Error ? error.message : String(error) }))
    }
    const validate = parseDocument(nextText, YAML_OPTIONS)
    if (validate.errors.length > 0) {
      throw new Error(options.t('config.error.validate', { message: validate.errors[0]?.message ?? '' }))
    }
    if (nextText !== remoteText) {
      await mkdirp(sftp, paths.profileDir, options.t)
      const tmp = posix.join(paths.profileDir, `.cordis.patch.yml.drw-${process.pid}-${Date.now()}.tmp`)
      await sftp.writeFile(tmp, nextText, 0o600)
      try {
        await replaceRemote(sftp, tmp, remotePatch)
      } catch (error) {
        try {
          await sftp.unlink(tmp)
        } catch {
          // ignore
        }
        throw error
      }
      patchChanged = true
    }
  }

  const nextState: SyncState = {
    injected: nextBackup,
    ...(nextDefaultState === undefined ? {} : { defaultModel: nextDefaultState }),
  }
  const stateChanged = stableStringify(previous) !== stableStringify(nextState)
  if (stateChanged) {
    if (Object.keys(nextBackup).length === 0 && nextDefaultState === undefined) {
      await sftp.unlink(statePath).catch(() => undefined)
    } else {
      await mkdirp(sftp, paths.runDir, options.t)
      await sftp.writeFile(statePath, `${JSON.stringify(nextState)}\n`, 0o600)
    }
  }

  const changed = patchChanged || stateChanged
  if (changed) {
    if (options.mode === 'local-proxy' && proxied.length > 0) {
      options.log(options.t('model.log.proxied', { count: proxied.length, providers: proxied.join(', ') }))
    } else if (options.mode === 'local-env' && injected.length > 0) {
      options.log(options.t('model.log.injected', { count: injected.length, providers: injected.join(', ') }))
    } else if (restored) {
      options.log(options.t('model.log.restored'))
    }
    if (desiredDefault !== undefined && nextDefaultState !== undefined) {
      const effort =
        desiredDefault.reasoningEffort === undefined
          ? ''
          : options.t('model.log.effortSuffix', { effort: desiredDefault.reasoningEffort })
      options.log(
        options.t('model.log.defaultModel', {
          provider: remoteDefaultModelProvider(desiredDefault.provider),
          model: desiredDefault.model,
          effort,
        }),
      )
    } else if (defaultRestored) {
      options.log(options.t('model.log.defaultModelRestored'))
    }
  }
  if (skipped.length > 0) {
    options.log(options.t('model.log.skipped', { count: skipped.length, providers: skipped.join(', ') }))
  }
  return { changed, proxied, injected, skipped, restored }
}
