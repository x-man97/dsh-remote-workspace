import { basename, join } from 'node:path'
import { posix } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

import type {
  ApplyRequest,
  ConflictPolicy,
  CredentialMode,
  CredentialStatus,
  InstallNetwork,
  LocalBundleInfo,
  MachineAddInput,
  MachineConnectionPatch,
  MachineInfo,
  MachineState,
  MachineStateView,
  MachineStatus,
  MachineConfig,
  ManualMachine,
  OpenWindowResult,
  OperationSnapshot,
  PlanItem,
  PlanRequest,
  PlanResult,
  PluginRow,
  RemoteBundleInfo,
  RemotePluginsView,
  Settings,
  RemoteWorkspaceInfo,
} from '../shared/types.js'
import { DEFAULT_CREDENTIAL_MODE } from '../shared/types.js'
import {
  resolveLocalCredentialValue,
  resolveLocalDeepSeekAccount,
  resolveLocalDeepSeekCredential,
  resolveLocalDeepSeekUpstream,
  type DeepSeekCredentialSource,
} from './credential/local-credentials.js'
import { credentialProxyBaseUrl, LocalCredentialProxy } from './credential/proxy.js'
import { ServiceError } from './errors.js'
import {
  isProxyableModelProvider,
  localEnvProviderEnv as buildLocalModelProviderEnv,
  proxyProviderEnv as buildProxyModelProviderEnv,
  readLocalDefaultModel,
  readLocalModelProviders,
  syncRemoteModelProviders,
  type LocalDefaultModel,
  type LocalModelProvider,
} from './model-providers.js'
import type { HostLocale, HostMessageKey, Translator } from './i18n.js'
import { OperationManager, type OperationHandle } from './operations.js'
import type { HostPaths } from './paths.js'
import { resolveHostPaths } from './paths.js'
import { listLocalBundles } from './plugins/local.js'
import { buildPluginRows, normalizeRemoteBundles } from './plugins/remote.js'
import { RemoteApi, RemoteApiError } from './remote-api/client.js'
import {
  ensureNode,
  ensureProfile,
  ensureRuntime,
  isPidAlive,
  probeRemote,
  readRunInfo,
  resolveRemotePaths,
  startRuntime,
  stopRuntime,
  type RemotePaths,
  type RemoteRuntime,
  type RunInfo,
} from './runtime/manager.js'
import { readSshConfigHosts } from './ssh/ssh-config.js'
import { SshTransport } from './ssh/transport.js'
import { createLocalStore, normalizeSettings, type HostOverride, type LocalStore } from './store.js'
import { collectDataPlan, packageDataRoots, syncDataToRemote } from './sync/data.js'
import { readLocalPatchEntries, syncConfigToRemote } from './sync/config.js'
import type { RemoteTransport } from './transport.js'
import { allocateLocalPort, Tunnel } from './tunnel/forward.js'
import { RemoteProxyTunnel } from './tunnel/proxy-tunnel.js'
import { ReverseForward } from './tunnel/reverse.js'
import { errorMessage, randomId, shq } from './util.js'
import { listWslDistros } from './wsl/distros.js'
import { WslTransport } from './wsl/transport.js'

interface MachineSession {
  status: MachineStatus
  transport?: RemoteTransport
  proxyTunnel?: RemoteProxyTunnel
  credentialProxy?: LocalCredentialProxy
  credentialForward?: ReverseForward
  installConfig?: {
    installNetwork: InstallNetwork
    npmRegistry: string
    nodeMirror: string
    envVars: Record<string, string>
    credentialMode: CredentialMode
  }
  tunnel?: Tunnel
  runtime?: RemoteRuntime
  paths?: RemotePaths
  run?: RunInfo
  api?: RemoteApi
  remoteHome?: string
}

export interface ApplyExtras {
  autoApproveBuilds?: boolean
}

const LOCAL_ENV_KEYS = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
]

const CREDENTIAL_SOURCE_KEYS: Record<DeepSeekCredentialSource, HostMessageKey> = {
  'credentials-file': 'credential.source.credentials-file',
  env: 'credential.source.env',
  dotenv: 'credential.source.dotenv',
  account: 'credential.source.account',
}

const CUSTOM_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const RESERVED_ENV_KEYS = new Set(['DSH_HOME', 'DSH_AGENTS_HOME'])

/** Validate per-host custom environment variables (plain key → string map; reserved keys rejected). */
function resolveCustomEnvVars(raw: unknown, t: Translator): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ServiceError('INVALID_ENV_VARS', t('error.envVarsInvalid'))
  }
  const envVars: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim()
    if (!CUSTOM_ENV_KEY.test(key)) throw new ServiceError('INVALID_ENV_VARS', t('error.envVarKey', { key: rawKey.slice(0, 60) }))
    if (typeof rawValue !== 'string') throw new ServiceError('INVALID_ENV_VARS', t('error.envVarValue', { key }))
    if (RESERVED_ENV_KEYS.has(key)) throw new ServiceError('INVALID_ENV_VARS', t('error.envVarReserved', { key }))
    envVars[key] = rawValue
  }
  return envVars
}

function sameStringRecord(left: Record<string, string> | undefined, right: Record<string, string>): boolean {
  const a = left ?? {}
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(right).length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || a[key] !== right[key]) return false
  }
  return true
}

/** Deterministic per-machine placeholder credential; never a real secret. */
function credentialPlaceholderToken(machineId: string): string {
  return `drw-placeholder-${createHash('sha256').update(machineId).digest('hex').slice(0, 24)}`
}

function now(): number {
  return Date.now()
}

export class RemoteWorkspaceService {
  readonly paths: HostPaths
  private readonly store: LocalStore
  private readonly ops = new OperationManager()
  private readonly sessions = new Map<string, MachineSession>()
  private readonly ctx: any

  constructor(ctx: any) {
    this.ctx = ctx
    this.paths = resolveHostPaths(ctx)
    this.store = createLocalStore(this.paths.dataDir)
  }

  // ── settings ────────────────────────────────────────────────────────────

  getSettings(): Settings {
    return this.store.settings.load()
  }

  updateSettings(partial: Partial<Settings>): Settings {
    const current = this.store.settings.load()
    const next = normalizeSettings({ ...current, ...partial })
    this.store.settings.save(next)
    return next
  }

  getCredentialStatus(t: Translator, mode?: CredentialMode): CredentialStatus {
    const modelProviders = this.localModelProviders().map((provider) => provider.id)
    const providerInfo = modelProviders.length > 0 ? { modelProviders } : {}
    if (mode === 'local-env') {
      // Environment variable injection can only carry an API key, never the account sign-in token.
      const apiKey = resolveLocalCredentialValue(this.paths.localHome, 'DEEPSEEK_API_KEY')
      if (apiKey === undefined) {
        const accountAvailable = resolveLocalDeepSeekAccount(this.paths.localHome) !== undefined
        return {
          provider: 'DeepSeek',
          available: false,
          ...(accountAvailable ? { accountAvailable: true } : {}),
          ...providerInfo,
        }
      }
      return {
        provider: 'DeepSeek',
        available: true,
        kind: 'api-key',
        source: t(CREDENTIAL_SOURCE_KEYS[apiKey.source]),
        ...providerInfo,
      }
    }
    const credential = resolveLocalDeepSeekCredential(this.paths.localHome, this.deepSeekPreference())
    if (credential === undefined) return { provider: 'DeepSeek', available: false, ...providerInfo }
    return {
      provider: 'DeepSeek',
      available: true,
      kind: credential.kind,
      source: t(CREDENTIAL_SOURCE_KEYS[credential.source]),
      ...providerInfo,
    }
  }

  // ── machines & workspaces ──────────────────────────────────────────────

  listMachines(): MachineInfo[] {
    const ports = this.store.ports.load()
    const configs = this.store.machineConfig.load()
    const hiddenHosts = new Set(this.store.hiddenHosts.load())
    const hostOverrides = this.store.hostOverrides.load()
    const machineSecrets = this.store.machineSecrets.load()
    const hasPassword = (id: string): boolean => {
      const password = machineSecrets[id]?.password
      return typeof password === 'string' && password !== ''
    }
    const configOf = (id: string): MachineConfig => {
      const record = configs[id]
      const credentialMode: CredentialMode =
        record?.credentialMode === 'local-env' ||
        record?.credentialMode === 'local-proxy' ||
        record?.credentialMode === 'remote-native'
          ? record.credentialMode
          : DEFAULT_CREDENTIAL_MODE
      return {
        installNetwork: record?.installNetwork === 'tunnel' ? 'tunnel' : 'direct',
        ...(typeof record?.npmRegistry === 'string' && record.npmRegistry !== '' ? { npmRegistry: record.npmRegistry } : {}),
        ...(typeof record?.nodeMirror === 'string' && record.nodeMirror !== '' ? { nodeMirror: record.nodeMirror } : {}),
        ...(record?.envVars !== undefined && Object.keys(record.envVars).length > 0 ? { envVars: { ...record.envVars } } : {}),
        credentialMode,
      }
    }
    const result: MachineInfo[] = []
    for (const distro of listWslDistros()) {
      const id = `wsl:${distro.name}`
      result.push({
        id,
        name: distro.name,
        host: 'wsl',
        port: 0,
        user: '',
        source: 'wsl',
        distro: distro.name,
        ...(ports[id] === undefined ? {} : { localPort: ports[id] }),
        ...configOf(id),
        ...(hiddenHosts.has(id) ? { hidden: true } : {}),
      })
    }
    for (const host of readSshConfigHosts()) {
      const id = `ssh:${host.alias}`
      const override = hostOverrides[id]
      const identityFile = override?.identityFile ?? host.identityFile
      result.push({
        id,
        name: override?.name ?? host.alias,
        host: override?.host ?? host.host,
        port: override?.port ?? host.port,
        user: override?.user ?? host.user,
        ...(identityFile === undefined ? {} : { identityFile }),
        source: 'ssh-config',
        ...(ports[id] === undefined ? {} : { localPort: ports[id] }),
        ...configOf(id),
        ...(hiddenHosts.has(id) ? { hidden: true } : {}),
        ...(hasPassword(id) ? { hasPassword: true } : {}),
      })
    }
    for (const machine of this.store.machines.load()) {
      result.push({
        id: machine.id,
        name: machine.name,
        host: machine.host,
        port: machine.port,
        user: machine.user,
        ...(machine.identityFile === undefined ? {} : { identityFile: machine.identityFile }),
        source: 'manual',
        ...(machine.localPort === undefined ? {} : { localPort: machine.localPort }),
        ...configOf(machine.id),
        ...(hiddenHosts.has(machine.id) ? { hidden: true } : {}),
        ...(hasPassword(machine.id) ? { hasPassword: true } : {}),
      })
    }
    return result
  }

  resolveMachine(machineId: string, t: Translator): MachineInfo {
    const machine = this.listMachines().find((item) => item.id === machineId)
    if (machine === undefined) throw new ServiceError('UNKNOWN_MACHINE', t('error.unknownMachine', { id: machineId }))
    return machine
  }

  addManualMachine(
    input: {
      name?: string
      host?: string
      port?: number
      user?: string
      identityFile?: string
      password?: string
      installNetwork?: InstallNetwork
      npmRegistry?: string
      nodeMirror?: string
      envVars?: Record<string, string>
      credentialMode?: CredentialMode
    },
    t: Translator,
  ): MachineInfo {
    const host = (input.host ?? '').trim()
    if (host === '' || /\s/.test(host)) throw new ServiceError('INVALID_MACHINE', t('error.invalidHost'))
    const port = Number(input.port ?? 22)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new ServiceError('INVALID_MACHINE', t('error.invalidPort'))
    const user = (input.user ?? '').trim()
    if (user === '' || /\s/.test(user)) throw new ServiceError('INVALID_MACHINE', t('error.invalidUser'))
    const name = (input.name ?? '').trim() || `${user}@${host}`
    const identityFile = (input.identityFile ?? '').trim()
    const hasConfigInput =
      input.installNetwork !== undefined ||
      input.npmRegistry !== undefined ||
      input.nodeMirror !== undefined ||
      input.envVars !== undefined ||
      input.credentialMode !== undefined
    const nextConfig = hasConfigInput
      ? this.resolveMachineConfigPatch(
          { installNetwork: 'direct', npmRegistry: '', nodeMirror: '', envVars: {}, credentialMode: DEFAULT_CREDENTIAL_MODE },
          {
            ...(input.installNetwork === undefined ? {} : { installNetwork: input.installNetwork }),
            ...(input.npmRegistry === undefined ? {} : { npmRegistry: input.npmRegistry }),
            ...(input.nodeMirror === undefined ? {} : { nodeMirror: input.nodeMirror }),
            ...(input.envVars === undefined ? {} : { envVars: input.envVars }),
            ...(input.credentialMode === undefined ? {} : { credentialMode: input.credentialMode }),
          },
          t,
        )
      : undefined
    const machine: ManualMachine = {
      id: randomId('m'),
      name,
      host,
      port,
      user,
      ...(identityFile === '' ? {} : { identityFile }),
      createdAt: now(),
    }
    const machines = this.store.machines.load()
    machines.push(machine)
    this.store.machines.save(machines)
    this.saveMachinePassword(machine.id, input.password)
    if (nextConfig !== undefined) {
      const configs = this.store.machineConfig.load()
      configs[machine.id] = {
        installNetwork: nextConfig.installNetwork,
        ...(nextConfig.npmRegistry === '' ? {} : { npmRegistry: nextConfig.npmRegistry }),
        ...(nextConfig.nodeMirror === '' ? {} : { nodeMirror: nextConfig.nodeMirror }),
        ...(Object.keys(nextConfig.envVars).length === 0 ? {} : { envVars: nextConfig.envVars }),
        credentialMode: nextConfig.credentialMode,
      }
      this.store.machineConfig.save(configs)
    }
    return this.resolveMachine(machine.id, t)
  }

  removeManualMachine(machineId: string, t: Translator): void {
    const machine = this.resolveMachine(machineId, t)
    if (machine.source !== 'manual') throw new ServiceError('NOT_REMOVABLE', t('error.notRemovable'))
    this.disconnect(machineId)
    this.store.machines.save(this.store.machines.load().filter((item) => item.id !== machineId))
    const hiddenHosts = this.store.hiddenHosts.load()
    if (hiddenHosts.includes(machineId)) {
      this.store.hiddenHosts.save(hiddenHosts.filter((id) => id !== machineId))
    }
    this.deleteMachineSecret(machineId)
  }

  /** Hide or show a host in the host list; the host itself stays registered and usable. */
  setMachineHidden(machineId: string, hidden: boolean, t: Translator): MachineInfo {
    this.resolveMachine(machineId, t)
    const current = this.store.hiddenHosts.load()
    if (hidden) {
      if (!current.includes(machineId)) this.store.hiddenHosts.save([...current, machineId])
    } else if (current.includes(machineId)) {
      this.store.hiddenHosts.save(current.filter((id) => id !== machineId))
    }
    return this.resolveMachine(machineId, t)
  }

  /** Edit SSH connection fields (and optionally the password) of a manual or ~/.ssh/config host. */
  updateMachineConnection(machineId: string, input: MachineConnectionPatch, t: Translator): MachineInfo {
    const machine = this.resolveMachine(machineId, t)
    if (machine.source === 'wsl') throw new ServiceError('NOT_EDITABLE', t('error.notEditable'))
    let name: string | undefined
    if (input.name !== undefined) {
      name = input.name.trim()
      if (name === '') throw new ServiceError('INVALID_MACHINE', t('error.invalidName'))
    }
    let host: string | undefined
    if (input.host !== undefined) {
      host = input.host.trim()
      if (host === '' || /\s/.test(host)) throw new ServiceError('INVALID_MACHINE', t('error.invalidHost'))
    }
    let port: number | undefined
    if (input.port !== undefined) {
      const value = Number(input.port)
      if (!Number.isInteger(value) || value <= 0 || value > 65535) {
        throw new ServiceError('INVALID_MACHINE', t('error.invalidPort'))
      }
      port = value
    }
    let user: string | undefined
    if (input.user !== undefined) {
      user = input.user.trim()
      if (user === '' || /\s/.test(user)) throw new ServiceError('INVALID_MACHINE', t('error.invalidUser'))
    }
    let identityFile: string | undefined
    if (input.identityFile !== undefined) identityFile = input.identityFile.trim()
    const password = input.password
    const nextIdentityFile =
      identityFile === undefined ? machine.identityFile : identityFile === '' ? undefined : identityFile
    const connectionChanged =
      (host !== undefined && host !== machine.host) ||
      (port !== undefined && port !== machine.port) ||
      (user !== undefined && user !== machine.user) ||
      nextIdentityFile !== machine.identityFile ||
      (password !== undefined && password !== '') ||
      (password === '' && machine.hasPassword === true)
    if (machine.source === 'manual') {
      const machines = this.store.machines.load()
      const index = machines.findIndex((item) => item.id === machineId)
      if (index === -1) throw new ServiceError('UNKNOWN_MACHINE', t('error.unknownMachine', { id: machineId }))
      const current = machines[index]!
      const next: ManualMachine = {
        ...current,
        ...(name === undefined ? {} : { name }),
        ...(host === undefined ? {} : { host }),
        ...(port === undefined ? {} : { port }),
        ...(user === undefined ? {} : { user }),
      }
      if (identityFile !== undefined) {
        if (identityFile === '') delete next.identityFile
        else next.identityFile = identityFile
      }
      machines[index] = next
      this.store.machines.save(machines)
    } else {
      const overrides = this.store.hostOverrides.load()
      const next: HostOverride = { ...overrides[machineId] }
      if (name !== undefined) next.name = name
      if (host !== undefined) next.host = host
      if (port !== undefined) next.port = port
      if (user !== undefined) next.user = user
      if (identityFile !== undefined) {
        if (identityFile === '') delete next.identityFile
        else next.identityFile = identityFile
      }
      if (Object.keys(next).length === 0) delete overrides[machineId]
      else overrides[machineId] = next
      this.store.hostOverrides.save(overrides)
    }
    this.saveMachinePassword(machineId, password)
    if (connectionChanged) this.disconnect(machineId)
    return this.resolveMachine(machineId, t)
  }

  private saveMachinePassword(machineId: string, password: string | undefined): void {
    if (password === undefined) return
    const secrets = this.store.machineSecrets.load()
    if (password === '') {
      if (secrets[machineId] === undefined) return
      delete secrets[machineId]
      this.store.machineSecrets.save(secrets)
      return
    }
    secrets[machineId] = { password }
    this.store.machineSecrets.save(secrets)
  }

  private deleteMachineSecret(machineId: string): void {
    const secrets = this.store.machineSecrets.load()
    if (secrets[machineId] === undefined) return
    delete secrets[machineId]
    this.store.machineSecrets.save(secrets)
  }

  getMachineStatus(machineId: string): MachineStatus {
    return this.sessions.get(machineId)?.status ?? { machineId, state: 'disconnected', updatedAt: now() }
  }

  private setStatus(session: MachineSession, state: MachineState, message?: string, extra?: Partial<MachineStatus>): void {
    session.status = {
      machineId: session.status.machineId,
      state,
      ...(message === undefined ? {} : { message }),
      ...(extra?.localPort === undefined ? {} : { localPort: extra.localPort }),
      ...(extra?.remotePort === undefined ? {} : { remotePort: extra.remotePort }),
      ...(extra?.runtimeVersion === undefined ? {} : { runtimeVersion: extra.runtimeVersion }),
      updatedAt: now(),
    }
  }

  // ── state view ──────────────────────────────────────────────────────────

  async getStateView(locale: HostLocale = 'zh'): Promise<MachineStateView> {
    const settings = this.getSettings()
    let localBundles: LocalBundleInfo[] = []
    let localBundlesError: string | undefined
    try {
      localBundles = await listLocalBundles(this.ctx, this.paths, locale)
    } catch (error) {
      localBundlesError = errorMessage(error)
    }
    const machines = this.listMachines().map((machine) => ({
      ...machine,
      status: this.getMachineStatus(machine.id),
    }))
    return {
      machines,
      settings,
      localBundles,
      ...(localBundlesError === undefined ? {} : { localBundlesError }),
      dshVersion: this.paths.dshVersion,
    }
  }

  /** Workspaces already present in the remote DSH runtime (read from its workspace storage). */
  async getRemoteWorkspaces(machineId: string, t: Translator): Promise<RemoteWorkspaceInfo[]> {
    const session = this.requireSession(machineId, t)
    const sftp = await session.transport!.sftp()
    let raw: string
    try {
      raw = (await sftp.readFile(posix.join(session.paths!.homeDir, 'storages', 'workspace.json'))).toString('utf8')
    } catch {
      return []
    }
    try {
      const parsed = JSON.parse(raw) as {
        global?: { workspaceIds?: unknown }
        tables?: { workspaces?: Record<string, unknown> }
      }
      const table = (parsed.tables?.workspaces ?? {}) as Record<
        string,
        { path?: unknown; title?: unknown; sessionIds?: unknown; updatedAt?: unknown }
      >
      const ordered = Array.isArray(parsed.global?.workspaceIds)
        ? parsed.global.workspaceIds.filter((id): id is string => typeof id === 'string')
        : []
      for (const id of Object.keys(table)) if (!ordered.includes(id)) ordered.push(id)
      const list: RemoteWorkspaceInfo[] = []
      for (const id of ordered) {
        const record = table[id]
        if (record === null || typeof record !== 'object') continue
        const path = typeof record.path === 'string' ? record.path : ''
        const title =
          typeof record.title === 'string' && record.title !== ''
            ? record.title
            : (path.split('/').filter((part) => part !== '').pop() ?? id)
        list.push({
          id,
          title,
          path,
          sessionCount: Array.isArray(record.sessionIds) ? record.sessionIds.length : 0,
          ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {}),
        })
      }
      return list
    } catch {
      return []
    }
  }

  // ── operations ──────────────────────────────────────────────────────────

  getOperation(opId: string, t: Translator): OperationSnapshot {
    const op = this.ops.get(opId)
    if (op === undefined) throw new ServiceError('UNKNOWN_OPERATION', t('error.unknownOperation', { id: opId }))
    return op
  }

  // ── connection lifecycle ───────────────────────────────────────────────

  private credentialEnv(mode: CredentialMode): Record<string, string> {
    if (mode !== 'local-env') return {}
    const env: Record<string, string> = {}
    for (const key of LOCAL_ENV_KEYS) {
      if (key === 'DEEPSEEK_API_KEY' || key === 'DEEPSEEK_BASE_URL') continue
      const value = process.env[key]
      if (typeof value === 'string' && value !== '') env[key] = value
    }
    const deepseek = resolveLocalDeepSeekCredential(this.paths.localHome)
    if (deepseek?.kind === 'api-key') {
      const key = deepseek.headers['x-api-key']
      if (key !== undefined && key !== '') env.DEEPSEEK_API_KEY = key
    }
    env.DEEPSEEK_BASE_URL = resolveLocalDeepSeekUpstream(this.paths.localHome)
    return env
  }

  private getPreferredCredentialPort(machineId: string): number {
    return this.store.credentialPorts.load()[machineId] ?? 0
  }

  private savePreferredCredentialPort(machineId: string, port: number): void {
    const ports = this.store.credentialPorts.load()
    if (ports[machineId] === port) return
    ports[machineId] = port
    this.store.credentialPorts.save(ports)
  }

  private getPreferredProxyPort(machineId: string): number {
    return this.store.proxyPorts.load()[machineId] ?? 0
  }

  private savePreferredProxyPort(machineId: string, port: number): void {
    const ports = this.store.proxyPorts.load()
    if (ports[machineId] === port) return
    ports[machineId] = port
    this.store.proxyPorts.save(ports)
  }

  private proxyEnv(proxyPort: number): Record<string, string> {
    const proxyUrl = `http://127.0.0.1:${proxyPort}`
    const noProxy = '127.0.0.1,localhost,::1'
    return {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      ALL_PROXY: proxyUrl,
      all_proxy: proxyUrl,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    }
  }

  private networkLabel(network: InstallNetwork, t: Translator): string {
    return network === 'direct' ? t('network.direct') : t('network.tunnel')
  }

  private machineConfigFor(machineId: string): {
    installNetwork: InstallNetwork
    npmRegistry: string
    nodeMirror: string
    envVars: Record<string, string>
    credentialMode: CredentialMode
  } {
    const record = this.store.machineConfig.load()[machineId]
    const credentialMode: CredentialMode =
      record?.credentialMode === 'local-env' ||
      record?.credentialMode === 'local-proxy' ||
      record?.credentialMode === 'remote-native'
        ? record.credentialMode
        : DEFAULT_CREDENTIAL_MODE
    return {
      installNetwork: record?.installNetwork === 'tunnel' ? 'tunnel' : 'direct',
      npmRegistry: typeof record?.npmRegistry === 'string' ? record.npmRegistry : '',
      nodeMirror: typeof record?.nodeMirror === 'string' ? record.nodeMirror : '',
      envVars: { ...(record?.envVars ?? {}) },
      credentialMode,
    }
  }

  private resolveMachineConfigPatch(
    current: {
      installNetwork: InstallNetwork
      npmRegistry: string
      nodeMirror: string
      envVars: Record<string, string>
      credentialMode: CredentialMode
    },
    input: {
      installNetwork?: unknown
      npmRegistry?: unknown
      nodeMirror?: unknown
      envVars?: unknown
      credentialMode?: unknown
    },
    t: Translator,
  ): {
    installNetwork: InstallNetwork
    npmRegistry: string
    nodeMirror: string
    envVars: Record<string, string>
    credentialMode: CredentialMode
  } {
    let installNetwork: InstallNetwork = current.installNetwork
    if (input.installNetwork !== undefined) {
      if (input.installNetwork !== 'tunnel' && input.installNetwork !== 'direct') {
        throw new ServiceError('INVALID_NETWORK', t('error.invalidNetwork'))
      }
      installNetwork = input.installNetwork
    }
    let npmRegistry = current.npmRegistry
    if (input.npmRegistry !== undefined) {
      if (typeof input.npmRegistry !== 'string') throw new ServiceError('INVALID_REGISTRY', t('error.registryNotString'))
      const raw = input.npmRegistry.trim()
      if (raw === '') npmRegistry = ''
      else {
        let parsed: URL
        try {
          parsed = new URL(raw)
        } catch {
          throw new ServiceError('INVALID_REGISTRY', t('error.registryInvalidUrl'))
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new ServiceError('INVALID_REGISTRY', t('error.registryProtocol'))
        }
        npmRegistry = raw
      }
    }
    let nodeMirror = current.nodeMirror
    if (input.nodeMirror !== undefined) {
      if (typeof input.nodeMirror !== 'string') throw new ServiceError('INVALID_NODE_MIRROR', t('error.nodeMirrorNotString'))
      const raw = input.nodeMirror.trim()
      if (raw === '') nodeMirror = ''
      else {
        let parsed: URL
        try {
          parsed = new URL(raw)
        } catch {
          throw new ServiceError('INVALID_NODE_MIRROR', t('error.nodeMirrorInvalidUrl'))
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new ServiceError('INVALID_NODE_MIRROR', t('error.nodeMirrorProtocol'))
        }
        nodeMirror = raw
      }
    }
    let credentialMode: CredentialMode = current.credentialMode
    if (input.credentialMode !== undefined) {
      if (
        input.credentialMode !== 'remote-native' &&
        input.credentialMode !== 'local-env' &&
        input.credentialMode !== 'local-proxy'
      ) {
        throw new ServiceError('INVALID_CREDENTIAL_MODE', t('error.invalidCredentialMode'))
      }
      credentialMode = input.credentialMode
    }
    let envVars = current.envVars
    if (input.envVars !== undefined) {
      envVars = resolveCustomEnvVars(input.envVars, t)
    }
    return { installNetwork, npmRegistry, nodeMirror, envVars, credentialMode }
  }

  /** Per-machine npm network, registry mirror, Node download source, custom env vars and model credential configuration. */
  setMachineConfig(
    machineId: string,
    input: {
      installNetwork?: unknown
      npmRegistry?: unknown
      nodeMirror?: unknown
      envVars?: unknown
      credentialMode?: unknown
    },
    t: Translator,
  ): MachineInfo {
    this.resolveMachine(machineId, t)
    const next = this.resolveMachineConfigPatch(this.machineConfigFor(machineId), input, t)
    const configs = this.store.machineConfig.load()
    configs[machineId] = {
      installNetwork: next.installNetwork,
      ...(next.npmRegistry === '' ? {} : { npmRegistry: next.npmRegistry }),
      ...(next.nodeMirror === '' ? {} : { nodeMirror: next.nodeMirror }),
      ...(Object.keys(next.envVars).length === 0 ? {} : { envVars: next.envVars }),
      credentialMode: next.credentialMode,
    }
    this.store.machineConfig.save(configs)
    return this.resolveMachine(machineId, t)
  }

  private localModelProviders(): LocalModelProvider[] {
    return readLocalModelProviders(
      join(this.paths.profileDir, 'cordis.patch.yml'),
      join(this.paths.localHome, 'cordis.patch.yml'),
    )
  }

  /** Local default model selection (`agent-default-model`); profile patch overridden by the home patch. */
  private localDefaultModel(): LocalDefaultModel | undefined {
    return readLocalDefaultModel(
      join(this.paths.profileDir, 'cordis.patch.yml'),
      join(this.paths.localHome, 'cordis.patch.yml'),
    )
  }

  /** Local DSH default route preference for the DeepSeek credential: `deepseek-account` prefers the account sign-in. */
  private deepSeekPreference(): { prefer: 'account' | 'api-key' } {
    return { prefer: this.localDefaultModel()?.provider === 'deepseek-account' ? 'account' : 'api-key' }
  }

  private modelProviderEnv(
    mode: CredentialMode,
    machineId: string,
    providers: LocalModelProvider[],
  ): Record<string, string> {
    if (mode === 'local-env') return buildLocalModelProviderEnv(providers, this.paths.localHome)
    if (mode === 'local-proxy') return buildProxyModelProviderEnv(providers, credentialPlaceholderToken(machineId))
    return {}
  }

  private async syncModelProviders(
    transport: RemoteTransport,
    paths: RemotePaths,
    mode: CredentialMode,
    remoteCredentialPort: number | undefined,
    providers: LocalModelProvider[],
    log: (line: string) => void,
    t: Translator,
  ): Promise<{ changed: boolean }> {
    let proxyOrigin: string | undefined
    if (mode === 'local-proxy') {
      if (remoteCredentialPort === undefined) throw new Error(t('credential.error.proxyNotReady'))
      proxyOrigin = `http://127.0.0.1:${remoteCredentialPort}`
    }
    const defaultModel = mode === 'remote-native' ? undefined : this.localDefaultModel()
    const result = await syncRemoteModelProviders(transport, paths, {
      mode,
      providers,
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(proxyOrigin === undefined ? {} : { proxyOrigin }),
      log,
      t,
    })
    return { changed: result.changed }
  }

  private installEnv(
    mode: CredentialMode,
    cfg: { installNetwork: InstallNetwork; npmRegistry: string; envVars?: Record<string, string> },
    proxyPort: number | undefined,
    credentialProxy?: { remotePort: number; placeholderToken: string },
    providerEnv: Record<string, string> = {},
  ): Record<string, string> {
    return {
      // Custom host variables go first so plugin-managed credential/proxy/registry variables always win.
      ...(cfg.envVars ?? {}),
      ...this.credentialEnv(mode),
      ...providerEnv,
      ...(credentialProxy === undefined
        ? {}
        : {
            DEEPSEEK_API_KEY: credentialProxy.placeholderToken,
            DEEPSEEK_BASE_URL: credentialProxyBaseUrl(credentialProxy.remotePort),
          }),
      ...(proxyPort === undefined ? {} : this.proxyEnv(proxyPort)),
      ...(cfg.npmRegistry === '' ? {} : { npm_config_registry: cfg.npmRegistry }),
    }
  }

  /**
   * npm spec used for remote installation. Registry plugins are pinned to the local version;
   * git/tarball specs pass through; local link/file dev plugins are not installable via npm.
   */
  private installSpecFor(bundle: LocalBundleInfo, t: Translator): { spec?: string; reason?: string } {
    const source = (bundle.source ?? '').trim()
    if (source !== '' && /^(link:|file:|portal:|\/|\.{1,2}\/|~\/|[A-Za-z]:\\)/i.test(source)) {
      return { reason: t('install.reason.localLink') }
    }
    if (source !== '' && (/^(git\+|git:|github:|gitlab:|bitbucket:|https?:)/i.test(source) || source.endsWith('.tgz'))) {
      return { spec: source }
    }
    if (bundle.version !== '') return { spec: `${bundle.name}@${bundle.version}` }
    if (source !== '') return { spec: source }
    return { reason: t('install.reason.missingVersion') }
  }

  private async getLocalPort(machineId: string, t: Translator): Promise<number> {
    const ports = this.store.ports.load()
    const existing = ports[machineId]
    if (typeof existing === 'number' && existing > 0) return existing
    const port = await allocateLocalPort(t)
    ports[machineId] = port
    this.store.ports.save(ports)
    return port
  }

  private async releaseLocalPort(machineId: string): Promise<void> {
    const ports = this.store.ports.load()
    if (ports[machineId] === undefined) return
    delete ports[machineId]
    this.store.ports.save(ports)
  }

  private async connectTransport(machine: MachineInfo, t: Translator, signal?: AbortSignal): Promise<RemoteTransport> {
    if (machine.source === 'wsl') {
      return WslTransport.connect(machine.distro ?? machine.name, t, signal)
    }
    const knownHosts = this.store.knownHosts.load()
    const password = this.store.machineSecrets.load()[machine.id]?.password
    return SshTransport.connect(
      {
        host: machine.host,
        port: machine.port,
        user: machine.user,
        ...(machine.identityFile === undefined ? {} : { identityFile: machine.identityFile }),
        ...(password === undefined || password === '' ? {} : { password }),
      },
      {
        knownHosts,
        t,
        ...(signal === undefined ? {} : { signal }),
        onNewHostKey: (fingerprint) => {
          const next = this.store.knownHosts.load()
          next[`${machine.host}:${machine.port}`] = fingerprint
          this.store.knownHosts.save(next)
        },
      },
    )
  }

  private async ensureConnected(machineId: string, op: OperationHandle | undefined, t: Translator): Promise<MachineSession> {
    const machine = this.resolveMachine(machineId, t)
    const throwIfAborted = (): void => {
      if (op?.signal.aborted === true) throw new ServiceError('ABORTED', t('connect.error.aborted'))
    }
    throwIfAborted()
    const existing = this.sessions.get(machineId)
    if (
      existing !== undefined &&
      existing.status.state === 'connected' &&
      existing.transport !== undefined &&
      !existing.transport.isClosed &&
      existing.tunnel !== undefined &&
      existing.api !== undefined &&
      existing.run !== undefined
    ) {
      op?.log(t('connect.log.reuse'))
      return existing
    }

    const session: MachineSession = {
      status: { machineId, state: 'checking', updatedAt: now() },
    }
    this.sessions.set(machineId, session)

    const settings = this.getSettings()
    const machineCfg = this.machineConfigFor(machineId)
    const localProviders = this.localModelProviders()
    const isWsl = machine.source === 'wsl'
    const stepSsh = op?.addStep(isWsl ? t('connect.step.wsl') : t('connect.step.ssh'))
    const stepNetwork = op?.addStep(t('connect.step.network'))
    const stepCredential =
      machineCfg.credentialMode === 'local-proxy' ? op?.addStep(t('connect.step.credential')) : undefined
    const stepProvision = op?.addStep(t('connect.step.provision'))
    const stepStart = op?.addStep(t('connect.step.start'))
    const stepTunnel = op?.addStep(t('connect.step.tunnel'))
    let tunnel: Tunnel | undefined
    let transport: RemoteTransport | undefined
    let credentialProxy: LocalCredentialProxy | undefined
    let credentialForward: ReverseForward | undefined
    let remoteCredentialPort: number | undefined
    try {
      op?.step(stepSsh ?? '', 'running')
      throwIfAborted()
      transport = await this.connectTransport(machine, t, op?.signal)
      session.transport = transport
      throwIfAborted()
      if (isWsl) {
        const distro = machine.distro ?? machine.name
        op?.step(stepSsh ?? '', 'done', `WSL · ${distro}`)
        op?.log(t('connect.log.wslConnected', { distro }))
      } else {
        op?.step(stepSsh ?? '', 'done', `${machine.user}@${machine.host}:${machine.port}`)
        op?.log(t('connect.log.sshConnected', { target: `${machine.user}@${machine.host}:${machine.port}` }))
      }

      const homeResult = await transport.exec('echo "$HOME"', { timeoutMs: 15000 })
      throwIfAborted()
      const remoteHome = homeResult.stdout.trim()
      if (!remoteHome.startsWith('/')) throw new Error(t('error.remoteHome', { output: remoteHome.slice(0, 120) }))
      session.remoteHome = remoteHome
      const dshVersion = settings.dshVersionOverride || this.paths.dshVersion
      const rpaths = resolveRemotePaths(remoteHome, settings, dshVersion)
      const probe = await probeRemote(transport, t)
      throwIfAborted()
      op?.log(
        probe.systemNode === undefined
          ? t('connect.log.envNoNode', { os: probe.os, arch: probe.arch })
          : t('connect.log.envWithNode', { os: probe.os, arch: probe.arch, version: probe.systemNode.version }),
      )

      // WSL reverse tunnels are relayed by an in-distro Node helper; make sure it exists
      // before the network/credential steps establish their reverse forwards.
      if (isWsl && (machineCfg.installNetwork === 'tunnel' || machineCfg.credentialMode === 'local-proxy')) {
        const relayNode = await ensureNode(transport, rpaths, probe, {
          localDownload: machineCfg.installNetwork === 'tunnel' || !probe.hasCurl,
          ...(machineCfg.nodeMirror === '' ? {} : { nodeMirror: machineCfg.nodeMirror }),
          ...(op === undefined ? {} : { signal: op.signal }),
          log: (line) => op?.log(line),
          logReuse: false,
          t,
        })
        throwIfAborted()
        transport.configureRelay?.({
          nodePath: relayNode.nodePath,
          scriptPath: posix.join(rpaths.runDir, 'wsl-relay.cjs'),
        })
      }

      // Install network path applies to both runtime provisioning (Node download + DSH npm install)
      // and remote plugin installation (pnpm through the remote DSH process environment).
      session.installConfig = machineCfg
      let expectedProxyPort: number | undefined
      op?.step(stepNetwork ?? '', 'running')
      if (machineCfg.installNetwork === 'tunnel') {
        const proxyTunnel = new RemoteProxyTunnel(transport, this.getPreferredProxyPort(machineId), t)
        expectedProxyPort = await proxyTunnel.start()
        this.savePreferredProxyPort(machineId, expectedProxyPort)
        session.proxyTunnel = proxyTunnel
        throwIfAborted()
        op?.log(t('connect.log.networkTunnel', { port: expectedProxyPort }))
        op?.step(stepNetwork ?? '', 'done', t('connect.detail.networkTunnel', { port: expectedProxyPort }))
      } else {
        op?.log(t('connect.log.networkDirect'))
        op?.step(stepNetwork ?? '', 'done', t('network.direct'))
      }
      if (machineCfg.npmRegistry !== '') op?.log(t('connect.log.npmRegistry', { registry: machineCfg.npmRegistry }))
      if (machineCfg.nodeMirror !== '') op?.log(t('connect.log.nodeMirror', { mirror: machineCfg.nodeMirror }))
      if (Object.keys(machineCfg.envVars).length > 0) {
        op?.log(t('connect.log.envVars', { names: Object.keys(machineCfg.envVars).join(', ') }))
      }

      if (machineCfg.credentialMode === 'local-proxy') {
        op?.step(stepCredential ?? '', 'running')
        const resolved = resolveLocalDeepSeekCredential(this.paths.localHome, this.deepSeekPreference())
        const proxyableProviders = localProviders.filter(isProxyableModelProvider)
        if (resolved === undefined && proxyableProviders.length === 0) {
          throw new ServiceError('NO_LOCAL_CREDENTIAL', t('credential.error.missingLocal'))
        }
        credentialProxy = new LocalCredentialProxy(this.paths.localHome, t, this.paths.profileDir, {
          dshVersion: this.paths.dshVersion,
        })
        await credentialProxy.start()
        credentialForward = new ReverseForward(transport, this.getPreferredCredentialPort(machineId), t)
        remoteCredentialPort = await credentialForward.start(credentialProxy.port)
        this.savePreferredCredentialPort(machineId, remoteCredentialPort)
        session.credentialProxy = credentialProxy
        session.credentialForward = credentialForward
        throwIfAborted()
        if (resolved !== undefined) {
          op?.log(t('connect.log.credentialSource', { source: t(CREDENTIAL_SOURCE_KEYS[resolved.source]) }))
        }
        op?.log(t('connect.log.credentialProxy', { port: remoteCredentialPort }))
        op?.step(
          stepCredential ?? '',
          'done',
          t('connect.detail.credentialProxy', { port: remoteCredentialPort }),
        )
      }

      op?.step(stepProvision ?? '', 'running')
      this.setStatus(session, 'provisioning')
      throwIfAborted()
      const runtime = await ensureRuntime(transport, rpaths, probe, {
        pnpmVersion: this.paths.pnpmVersion,
        t,
        ...(expectedProxyPort === undefined ? {} : { proxyUrl: `http://127.0.0.1:${expectedProxyPort}` }),
        ...(machineCfg.npmRegistry === '' ? {} : { npmRegistry: machineCfg.npmRegistry }),
        ...(machineCfg.nodeMirror === '' ? {} : { nodeMirror: machineCfg.nodeMirror }),
        ...(op === undefined ? {} : { signal: op.signal }),
        log: (line) => op?.log(line),
      })
      throwIfAborted()
      await ensureProfile(transport, rpaths, runtime, (line) => op?.log(line), t)
      throwIfAborted()
      if (session.proxyTunnel !== undefined) {
        op?.log(t('connect.log.proxyHitsProvision', { count: session.proxyTunnel.hits }))
      }
      const providerSync = await this.syncModelProviders(
        transport,
        rpaths,
        machineCfg.credentialMode,
        remoteCredentialPort,
        localProviders,
        (line) => op?.log(line),
        t,
      )
      throwIfAborted()
      session.runtime = runtime
      session.paths = rpaths
      op?.step(
        stepProvision ?? '',
        'done',
        t('connect.detail.provision', {
          version: dshVersion,
          node: runtime.nodeSource === 'system' ? t('connect.nodeSource.system') : t('connect.nodeSource.managed'),
        }),
      )

      op?.step(stepStart ?? '', 'running')
      this.setStatus(session, 'starting')
      throwIfAborted()
      const localPort = await this.getLocalPort(machineId, t)
      let run = await readRunInfo(transport, rpaths)
      let reused = false
      if (run !== undefined) {
        const alive = await isPidAlive(transport, run.pid)
        const sameProxy = (run.proxyPort ?? undefined) === expectedProxyPort
        const sameRegistry = (run.npmRegistry ?? '') === machineCfg.npmRegistry
        const sameNetwork = sameProxy && sameRegistry
        const runCredentialMode = run.credentialMode ?? DEFAULT_CREDENTIAL_MODE
        const sameCredentialMode = runCredentialMode === machineCfg.credentialMode
        const sameCredentialPort =
          machineCfg.credentialMode !== 'local-proxy' ||
          (run.credentialProxyPort ?? 0) === (credentialForward?.remotePort ?? 0)
        const sameCredential = sameCredentialMode && sameCredentialPort
        const sameModelProviders = !providerSync.changed
        const sameEnvVars = sameStringRecord(run.envVars, machineCfg.envVars)
        if (
          alive &&
          run.version === runtime.version &&
          run.localPort === localPort &&
          sameNetwork &&
          sameCredential &&
          sameModelProviders &&
          sameEnvVars
        ) {
          reused = true
          op?.log(t('connect.log.reuseInstance', { pid: run.pid, port: run.remotePort }))
        } else if (alive) {
          const reason = !sameModelProviders
            ? t('connect.reason.modelProvidersChanged')
            : !sameCredential
              ? t('connect.reason.credentialChanged')
              : !sameNetwork
                ? t('connect.reason.networkChanged')
                : !sameEnvVars
                  ? t('connect.reason.envChanged')
                  : t('connect.reason.runtimeChanged')
          op?.log(t('connect.log.configMismatch', { reason }))
          await stopRuntime(transport, rpaths)
          run = undefined
        } else {
          const stalePidFile = run.pidFile
          run = undefined
          const files =
            stalePidFile === undefined ? shq(rpaths.runFile) : `${shq(rpaths.runFile)} ${shq(stalePidFile)}`
          await transport.exec(`rm -f ${files}`, { timeoutMs: 15000 }).catch(() => undefined)
        }
      }
      throwIfAborted()
      if (!reused || run === undefined) {
        const proxyCredential =
          credentialForward === undefined
            ? undefined
            : {
                remotePort: credentialForward.remotePort,
                placeholderToken: credentialPlaceholderToken(machineId),
              }
        const providerEnv = this.modelProviderEnv(machineCfg.credentialMode, machineId, localProviders)
        run = await startRuntime(transport, rpaths, runtime, localPort, {
          extraEnv: this.installEnv(
            machineCfg.credentialMode,
            machineCfg,
            expectedProxyPort,
            proxyCredential,
            providerEnv,
          ),
          t,
          ...(expectedProxyPort === undefined ? {} : { proxyPort: expectedProxyPort }),
          ...(machineCfg.npmRegistry === '' ? {} : { npmRegistry: machineCfg.npmRegistry }),
          ...(Object.keys(machineCfg.envVars).length === 0 ? {} : { envVars: machineCfg.envVars }),
          credentialMode: machineCfg.credentialMode,
          ...(op === undefined ? {} : { signal: op.signal }),
          ...(proxyCredential === undefined
            ? {}
            : {
                credentialProxyPort: proxyCredential.remotePort,
                credentialPlaceholderToken: proxyCredential.placeholderToken,
              }),
          log: (line) => op?.log(line),
        })
      }
      throwIfAborted()
      session.run = run
      op?.step(stepStart ?? '', 'done', t('connect.detail.started', { pid: run.pid, port: run.remotePort }))

      op?.step(stepTunnel ?? '', 'running')
      this.setStatus(session, 'tunnelling', undefined, {
        localPort,
        remotePort: run.remotePort,
        runtimeVersion: runtime.version,
      })
      tunnel = new Tunnel(localPort, transport, run.remotePort, t)
      try {
        await tunnel.start()
      } catch (error) {
        if (error instanceof ServiceError && error.code === 'PORT_IN_USE') {
          // The runtime was started trusting this port; stop it and let the next attempt pick a new port.
          await stopRuntime(transport, rpaths).catch(() => undefined)
          await this.releaseLocalPort(machineId)
          throw new Error(t('error.portInUseReleased', { port: localPort }))
        }
        throw error
      }
      session.tunnel = tunnel
      throwIfAborted()
      const api = await RemoteApi.connect(localPort, run.token, t)
      throwIfAborted()
      session.api = api
      this.setStatus(session, 'connected', undefined, {
        localPort,
        remotePort: run.remotePort,
        runtimeVersion: runtime.version,
      })
      op?.step(stepTunnel ?? '', 'done', t('connect.detail.tunnel', { local: localPort, remote: run.remotePort }))
      op?.log(t('connect.log.connected'))
      return session
    } catch (error) {
      if (tunnel !== undefined) await tunnel.close().catch(() => undefined)
      if (credentialForward !== undefined) await credentialForward.close().catch(() => undefined)
      if (credentialProxy !== undefined) await credentialProxy.close().catch(() => undefined)
      if (session.proxyTunnel !== undefined) await session.proxyTunnel.close().catch(() => undefined)
      session.proxyTunnel = undefined
      session.credentialForward = undefined
      session.credentialProxy = undefined
      if (transport !== undefined && !transport.isClosed) transport.end()
      session.transport = undefined
      session.tunnel = undefined
      session.api = undefined
      this.setStatus(session, 'failed', errorMessage(error))
      for (const stepId of [stepSsh, stepNetwork, stepCredential, stepProvision, stepStart, stepTunnel]) {
        if (stepId === undefined) continue
        const st = op?.snapshot.steps.find((s) => s.id === stepId)
        if (st?.state === 'running') op?.step(stepId, 'error')
      }
      throw error
    }
  }

  connect(machineId: string, t: Translator): string {
    const machine = this.resolveMachine(machineId, t)
    return this.ops.start(
      'connect',
      t('op.connect', { name: machine.name }),
      machineId,
      async (handle) => {
        await this.ensureConnected(machineId, handle, t)
        return { machineId }
      },
      t,
    )
  }

  /** Interrupt an in-flight connect and tear down whatever it has already set up. */
  abortConnect(machineId: string, t: Translator): boolean {
    this.resolveMachine(machineId, t)
    const opId = this.ops.findRunning('connect', machineId)
    if (opId === undefined) return false
    this.ops.abort(opId, t('connect.error.aborted'))
    this.disconnect(machineId)
    return true
  }

  disconnect(machineId: string): void {
    const session = this.sessions.get(machineId)
    if (session === undefined) return
    if (session.tunnel !== undefined) void session.tunnel.close()
    if (session.credentialForward !== undefined) void session.credentialForward.close()
    if (session.credentialProxy !== undefined) void session.credentialProxy.close()
    if (session.proxyTunnel !== undefined) void session.proxyTunnel.close()
    if (session.transport !== undefined && !session.transport.isClosed) session.transport.end()
    this.sessions.set(machineId, { status: { machineId, state: 'disconnected', updatedAt: now() } })
  }

  stopRuntime(machineId: string, t: Translator): string {
    const machine = this.resolveMachine(machineId, t)
    return this.ops.start(
      'stop',
      t('op.stop', { name: machine.name }),
      machineId,
      async (handle) => {
        let session = this.sessions.get(machineId)
        let transport = session?.transport
        let tempTransport = false
        if (transport === undefined || transport.isClosed) {
          transport = await this.connectTransport(machine, t)
          tempTransport = true
        }
        try {
          let paths = session?.paths
          if (paths === undefined) {
            const home = (await transport.exec('echo "$HOME"', { timeoutMs: 15000 })).stdout.trim()
            const settings = this.getSettings()
            paths = resolveRemotePaths(home, settings, settings.dshVersionOverride || this.paths.dshVersion)
          }
          const stopped = await stopRuntime(transport, paths)
          handle.log(stopped ? t('stop.log.stopped') : t('stop.log.none'))
          if (session?.tunnel !== undefined) await session.tunnel.close()
          if (session?.credentialForward !== undefined) await session.credentialForward.close().catch(() => undefined)
          if (session?.credentialProxy !== undefined) await session.credentialProxy.close().catch(() => undefined)
          if (session?.proxyTunnel !== undefined) await session.proxyTunnel.close().catch(() => undefined)
          if (!tempTransport && session?.transport !== undefined && !session.transport.isClosed) session.transport.end()
          this.sessions.set(machineId, { status: { machineId, state: 'disconnected', updatedAt: now() } })
          return { stopped }
        } finally {
          if (tempTransport) transport.end()
        }
      },
      t,
    )
  }

  async openWindow(machineId: string, t: Translator): Promise<OpenWindowResult> {
    const session = this.sessions.get(machineId)
    if (
      session === undefined ||
      session.status.state !== 'connected' ||
      session.tunnel === undefined ||
      session.run === undefined
    ) {
      throw new ServiceError('NOT_CONNECTED', t('error.notConnected'))
    }
    return {
      machineId,
      url: `${session.tunnel.origin}/?token=${encodeURIComponent(session.run.token)}`,
      localPort: session.tunnel.localPort,
    }
  }

  // ── remote plugin management ───────────────────────────────────────────

  private requireSession(
    machineId: string,
    t: Translator,
  ): MachineSession & { api: RemoteApi; tunnel: Tunnel; run: RunInfo; paths: RemotePaths; runtime: RemoteRuntime } {
    const session = this.sessions.get(machineId)
    if (
      session === undefined ||
      session.status.state !== 'connected' ||
      session.api === undefined ||
      session.tunnel === undefined ||
      session.run === undefined ||
      session.paths === undefined ||
      session.runtime === undefined ||
      session.transport === undefined ||
      session.transport.isClosed
    ) {
      throw new ServiceError('NOT_CONNECTED', t('error.notConnected'))
    }
    return session as MachineSession & { api: RemoteApi; tunnel: Tunnel; run: RunInfo; paths: RemotePaths; runtime: RemoteRuntime }
  }

  async getRemotePluginsView(machineId: string, t: Translator): Promise<RemotePluginsView> {
    const session = this.requireSession(machineId, t)
    const local = await listLocalBundles(this.ctx, this.paths, t.locale)
    let remote: RemoteBundleInfo[] = []
    try {
      remote = normalizeRemoteBundles(await session.api.listBundles(t), t.locale)
    } catch (error) {
      if (error instanceof RemoteApiError) throw new ServiceError(error.code, error.message)
      throw error
    }
    const rows: PluginRow[] = buildPluginRows(local, remote)
    return { machineId, local, remote, rows, remoteConnected: true }
  }

  async plan(machineId: string, request: PlanRequest, t: Translator): Promise<PlanResult> {
    const session = this.requireSession(machineId, t)
    const local = await listLocalBundles(this.ctx, this.paths, t.locale)
    const remote = normalizeRemoteBundles(await session.api.listBundles(t), t.locale)
    const localByName = new Map(local.map((item) => [item.name, item]))
    const remoteByName = new Map(remote.map((item) => [item.name, item]))
    const patchPath = join(this.paths.profileDir, 'cordis.patch.yml')
    const items: PlanItem[] = []
    const warnings: string[] = []
    for (const selection of request.plugins) {
      const localBundle = localByName.get(selection.name)
      const remoteBundle = remoteByName.get(selection.name)
      const notes: string[] = []
      const configEntries = selection.action === 'uninstall' ? [] : readLocalPatchEntries(patchPath, selection.name)
      const dataFiles = selection.action === 'uninstall' ? [] : collectDataPlan(this.paths, selection.name, t)
      const dataTotalBytes = dataFiles
        .filter((file) => file.skipped === undefined)
        .reduce((sum, file) => sum + file.size, 0)
      const sqliteCount = dataFiles.filter((file) => file.sqlite && file.skipped === undefined).length
      let canInstall = true
      if (selection.action === 'install' || selection.action === 'update' || selection.action === 'sync') {
        if (localBundle === undefined) {
          notes.push(t('plan.note.localMissing'))
          canInstall = false
        } else if (selection.action === 'install' || selection.action === 'update') {
          if (selection.action === 'update') {
            if (remoteBundle === undefined) {
              notes.push(t('plan.note.remoteMissingForUpdate'))
              canInstall = false
            } else {
              notes.push(t('plan.note.updateRemovesOld'))
            }
          }
          if (localBundle.isSelf) {
            notes.push(t('plan.note.selfPlugin'))
            canInstall = false
          }
          const resolved = this.installSpecFor(localBundle, t)
          if (resolved.spec === undefined) {
            notes.push(resolved.reason ?? t('plan.note.noSpec'))
            canInstall = false
          } else {
            notes.push(
              t('plan.note.installVia', {
                spec: resolved.spec,
                network: this.networkLabel(this.machineConfigFor(machineId).installNetwork, t),
              }),
            )
          }
        }
        if (selection.syncConfig) {
          notes.push(
            configEntries.length > 0
              ? t('plan.note.syncConfigCount', { count: configEntries.length })
              : t('plan.note.noConfig'),
          )
        }
        if (selection.syncData) {
          const skipped = dataFiles.filter((file) => file.skipped !== undefined).length
          notes.push(
            t('plan.note.dataFiles', { included: dataFiles.length - skipped }) +
              (skipped > 0 ? t('plan.note.dataFilesExcluded', { count: skipped }) : '') +
              (sqliteCount > 0 ? t('plan.note.dataFilesSqlite', { count: sqliteCount }) : ''),
          )
        }
      }
      if (selection.action === 'uninstall' && remoteBundle === undefined) {
        notes.push(t('plan.note.remoteNotInstalled'))
        canInstall = false
      }
      if (selection.action === 'sync' && remoteBundle === undefined) {
        notes.push(t('plan.note.remoteMissingForSync'))
      }
      const item: PlanItem = {
        name: selection.name,
        action: selection.action,
        ...(localBundle?.version ? { localVersion: localBundle.version } : {}),
        ...(remoteBundle?.version ? { remoteVersion: remoteBundle.version } : {}),
        notes,
        configEntries,
        dataFiles,
        dataTotalBytes,
        canInstall,
      }
      if (!canInstall) {
        warnings.push(t('plan.warning', { name: selection.name, reason: notes[notes.length - 1] ?? t('plan.notAllowed') }))
      }
      items.push(item)
    }
    return { machineId, conflictPolicy: request.conflictPolicy, items, warnings }
  }

  apply(machineId: string, request: ApplyRequest, extras: ApplyExtras, t: Translator): string {
    const machine = this.resolveMachine(machineId, t)
    return this.ops.start(
      'apply',
      t('op.apply', { name: machine.name }),
      machineId,
      async (handle) => {
        const session = this.requireSession(machineId, t)
        const errors: string[] = []
        const done: string[] = []
        let approvalRequired = false
        for (const selection of request.plugins) {
          const actions = {
            install: t('action.install'),
            update: t('action.update'),
            sync: t('action.sync'),
            uninstall: t('action.uninstall'),
          }
          const stepId = handle.addStep(`${actions[selection.action]} ${selection.name}`)
          handle.step(stepId, 'running')
          const details: string[] = []
          try {
            if (selection.action === 'uninstall') {
              await this.uninstallRemotePlugin(session, selection.name, handle, t)
              details.push(t('apply.detail.uninstalled'))
            } else {
              if (selection.action === 'update') {
                // Matches the official migration flow: HMR profiles refuse installing a package that is already installed.
                // Skip the uninstall when a previous attempt already removed it (e.g. approval retry after build-script block).
                const remoteBundles = normalizeRemoteBundles(await session.api.listBundles(t), t.locale)
                if (remoteBundles.some((bundle) => bundle.name === selection.name)) {
                  await this.uninstallRemotePlugin(session, selection.name, handle, t)
                }
                await this.installRemotePlugin(session, selection.name, handle, extras.autoApproveBuilds === true, t)
                details.push(t('apply.detail.updated'))
              } else if (selection.action === 'install') {
                await this.installRemotePlugin(session, selection.name, handle, extras.autoApproveBuilds === true, t)
                details.push(t('apply.detail.installed'))
              }
              if (selection.syncConfig) {
                const patchPath = join(this.paths.profileDir, 'cordis.patch.yml')
                const entries = readLocalPatchEntries(patchPath, selection.name)
                const result = await syncConfigToRemote(
                  session.transport!,
                  session.paths,
                  selection.name,
                  entries,
                  request.conflictPolicy,
                  posix.join(session.paths.backupsDir, handle.opId),
                  (line) => handle.log(line),
                  t,
                )
                if (result.changed) details.push(t('apply.detail.configAdded', { count: result.added }))
                else if (result.skippedConflict > 0) details.push(t('apply.detail.configKeptRemote'))
                else details.push(t('apply.detail.noConfig'))
              }
              if (selection.syncData) {
                const roots = packageDataRoots(this.paths, selection.name)
                const files = collectDataPlan(this.paths, selection.name, t)
                const result = await syncDataToRemote(
                  session.transport!,
                  session.paths,
                  selection.name,
                  roots,
                  files,
                  request.conflictPolicy,
                  posix.join(session.paths.backupsDir, handle.opId),
                  true,
                  (line) => handle.log(line),
                  t,
                )
                details.push(
                  t('apply.detail.dataSummary', {
                    copied: result.copied,
                    overwritten: result.overwritten,
                    skipped: result.skipped,
                    sqlite:
                      result.sqliteCopied > 0
                        ? t('apply.detail.dataSummarySqlite', { count: result.sqliteCopied })
                        : '',
                  }),
                )
                if (result.errors.length > 0) {
                  throw new Error(
                    t('apply.detail.dataSyncFailed', { errors: result.errors.join(t('sep.semicolon')) }),
                  )
                }
              }
            }
            handle.step(stepId, 'done', details.join(t('sep.comma')))
            done.push(selection.name)
          } catch (error) {
            const message = errorMessage(error)
            if (error instanceof ServiceError && error.code === 'BUILD_APPROVAL_REQUIRED') approvalRequired = true
            handle.step(stepId, 'error', message)
            handle.log(t('apply.log.itemFailed', { name: selection.name, message }))
            errors.push(t('apply.itemError', { name: selection.name, message }))
          }
        }
        if (errors.length > 0) {
          // Keep the request and the plugins already applied so an approval retry only handles the rest.
          handle.setResult({ applied: done, request })
          throw new ServiceError(
            approvalRequired ? 'BUILD_APPROVAL_REQUIRED' : 'APPLY_FAILED',
            errors.join(t('sep.semicolon')),
          )
        }
        return { applied: done }
      },
      t,
    )
  }

  private async restartSessionRuntime(
    session: MachineSession & { tunnel: Tunnel; run: RunInfo; paths: RemotePaths; runtime: RemoteRuntime },
    handle: OperationHandle,
    t: Translator,
  ): Promise<void> {
    const cfg = session.installConfig ?? this.machineConfigFor(session.status.machineId)
    const transport = session.transport!
    const mode: CredentialMode =
      session.run.credentialMode === 'local-env' ||
      session.run.credentialMode === 'local-proxy' ||
      session.run.credentialMode === 'remote-native'
        ? session.run.credentialMode
        : cfg.credentialMode
    handle.log(t('restart.log.start'))
    await stopRuntime(transport, session.paths)
    const proxyPort = session.proxyTunnel?.remotePort
    let proxyCredential: { remotePort: number; placeholderToken: string } | undefined
    if (mode === 'local-proxy') {
      const remotePort = session.credentialForward?.remotePort ?? session.run.credentialProxyPort
      if (remotePort === undefined) {
        throw new Error(t('credential.error.proxyNotReady'))
      }
      proxyCredential = {
        remotePort,
        placeholderToken: credentialPlaceholderToken(session.status.machineId),
      }
    }
    const localProviders = this.localModelProviders()
    const providerEnv = this.modelProviderEnv(mode, session.status.machineId, localProviders)
    const run = await startRuntime(transport, session.paths, session.runtime, session.run.localPort, {
      extraEnv: this.installEnv(mode, cfg, proxyPort, proxyCredential, providerEnv),
      t,
      ...(proxyPort === undefined ? {} : { proxyPort }),
      ...(cfg.npmRegistry === '' ? {} : { npmRegistry: cfg.npmRegistry }),
      ...(Object.keys(cfg.envVars ?? {}).length === 0 ? {} : { envVars: cfg.envVars }),
      credentialMode: mode,
      ...(proxyCredential === undefined
        ? {}
        : {
            credentialProxyPort: proxyCredential.remotePort,
            credentialPlaceholderToken: proxyCredential.placeholderToken,
          }),
      log: (line) => handle.log(line),
    })
    session.run = run
    session.tunnel.setRemotePort(run.remotePort)
    session.api = await RemoteApi.connect(run.localPort, run.token, t)
    this.setStatus(session, 'connected', undefined, {
      localPort: run.localPort,
      remotePort: run.remotePort,
      runtimeVersion: session.runtime.version,
    })
    handle.log(t('restart.log.done'))
  }

  private async installRemotePlugin(
    session: MachineSession & { api: RemoteApi; tunnel: Tunnel; run: RunInfo; paths: RemotePaths; runtime: RemoteRuntime },
    name: string,
    handle: OperationHandle,
    autoApproveBuilds: boolean,
    t: Translator,
  ): Promise<void> {
    const cfg = session.installConfig ?? this.machineConfigFor(session.status.machineId)
    const local = await listLocalBundles(this.ctx, this.paths, t.locale)
    const bundle = local.find((item) => item.name === name)
    if (bundle === undefined) throw new Error(t('install.error.notInLocal', { name }))
    const resolved = this.installSpecFor(bundle, t)
    if (resolved.spec === undefined) throw new Error(resolved.reason ?? t('install.error.noSpec', { name }))
    const spec = resolved.spec
    const registryNote = cfg.npmRegistry === '' ? '' : t('install.log.registryNote', { registry: cfg.npmRegistry })
    handle.log(
      t('install.log.installing', { spec, network: this.networkLabel(cfg.installNetwork, t), registry: registryNote }),
    )

    const inspected = await session.api.inspect(spec, t)
    // Some npm mirrors strip the top-level `dsh` field from registry metadata, so inspect can refuse a real
    // bundle with not-a-bundle; installBundle verifies the installed manifest itself and rolls back on failure.
    const metadataMissesBundle = inspected?.status === 'refused' && inspected?.problem === 'not-a-bundle'
    if (inspected?.status !== 'accepted' && !metadataMissesBundle) {
      throw new Error(
        t('install.error.inspectRejected', {
          problem: inspected?.problem ?? 'unknown',
          reason: inspected?.reason ?? '',
        }).trim(),
      )
    }
    if (metadataMissesBundle) {
      handle.log(t('install.log.inspectMetadataBypass', { name }))
    } else {
      if (inspected.bundle === false) throw new Error(t('install.error.notBundle'))
      if (typeof inspected.name === 'string' && inspected.name !== name) {
        handle.log(t('install.log.nameMismatch', { manifest: inspected.name, local: name }))
      }
    }

    const baseOptions: Record<string, unknown> = { requestId: randomUUID(), saveExact: true, enabled: true }
    let result = await session.api.installBundle(spec, baseOptions, t)
    if (result?.application === 'failed' && Array.isArray(result.pendingBuilds) && result.pendingBuilds.length > 0) {
      if (!autoApproveBuilds) {
        throw new ServiceError(
          'BUILD_APPROVAL_REQUIRED',
          t('install.error.buildApproval', { builds: result.pendingBuilds.join(', ') }),
        )
      }
      handle.log(t('install.log.buildApproved', { builds: result.pendingBuilds.join(', ') }))
      result = await session.api.installBundle(
        spec,
        {
          ...baseOptions,
          requestId: randomUUID(),
          approvedBuilds: result.pendingBuilds,
        },
        t,
      )
    }
    if (result?.application === 'failed') {
      const code = result.error?.code ?? 'unknown'
      if (code === 'not-bundle') throw new Error(t('install.error.notBundle'))
      const diagnostic = result.error?.diagnostic ?? ''
      throw new Error(
        t('install.error.failed', {
          code,
          detail: diagnostic !== '' ? t('install.error.diagnosticDetail', { diagnostic: diagnostic.slice(0, 300) }) : '',
        }),
      )
    }
    const hits = session.proxyTunnel?.hits ?? 0
    if (cfg.installNetwork === 'tunnel') {
      handle.log(t('install.log.proxyHits', { count: hits }))
    }
    const target = `${name}${typeof result?.version === 'string' ? `@${result.version}` : ''}`
    handle.log(t('install.log.installed', { target, application: String(result?.application ?? 'applied') }))
    if (result?.application === 'restart-required') {
      await this.restartSessionRuntime(session, handle, t)
    }
  }

  private async uninstallRemotePlugin(
    session: MachineSession & { api: RemoteApi; tunnel: Tunnel; run: RunInfo; paths: RemotePaths; runtime: RemoteRuntime },
    name: string,
    handle: OperationHandle,
    t: Translator,
  ): Promise<void> {
    const result = await session.api.removeBundle(name, t)
    if (result?.application === 'failed') {
      const code = result.error?.code ?? 'unknown'
      const diagnostic = result.error?.diagnostic ?? ''
      throw new Error(
        t('uninstall.error.failed', { code, detail: diagnostic !== '' ? ` ${diagnostic}` : '' }).trim(),
      )
    }
    handle.log(t('uninstall.log.done', { name }))
    if (result?.application === 'restart-required') {
      await this.restartSessionRuntime(session, handle, t)
    }
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.tunnel !== undefined) void session.tunnel.close()
      if (session.credentialForward !== undefined) void session.credentialForward.close()
      if (session.credentialProxy !== undefined) void session.credentialProxy.close()
      if (session.proxyTunnel !== undefined) void session.proxyTunnel.close()
      if (session.transport !== undefined && !session.transport.isClosed) session.transport.end()
    }
    this.sessions.clear()
  }
}
