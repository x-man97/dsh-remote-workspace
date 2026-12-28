import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type {
  ConflictPolicy,
  CredentialMode,
  InstallNetwork,
  ManualMachine,
  RemoteConnectionConfig,
  Settings,
  WindowMode,
} from '../shared/types.js'
import { normalizeRemoteConnectionInput } from './remote-connection.js'

export const DEFAULT_SETTINGS: Settings = {
  defaultSyncConfig: true,
  defaultSyncData: false,
  defaultConflictPolicy: 'keepRemote',
  windowMode: 'auto',
  remoteRoot: '~/.dsh-remote-workspace',
  profileName: 'remote',
  installStrategy: 'auto',
  dshVersionOverride: '',
}

export interface MachineConfigRecord {
  installNetwork?: InstallNetwork
  npmRegistry?: string
  nodeMirror?: string
  envVars?: Record<string, string>
  credentialMode?: CredentialMode
  remoteConnection?: RemoteConnectionConfig
  /** When true, connecting keeps a live managed remote runtime instead of restarting it. */
  keepRunningRuntime?: boolean
}

export interface HostOverride {
  name?: string
  host?: string
  port?: number
  user?: string
  identityFile?: string
}

export interface MachineSecretRecord {
  password?: string
}

function normalizeHostOverrides(raw: unknown): Record<string, HostOverride> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, HostOverride> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const entry: HostOverride = {}
    if (typeof record.name === 'string' && record.name.trim() !== '') entry.name = record.name.trim()
    if (typeof record.host === 'string' && record.host.trim() !== '') entry.host = record.host.trim()
    if (typeof record.port === 'number' && Number.isInteger(record.port) && record.port > 0 && record.port <= 65535) {
      entry.port = record.port
    }
    if (typeof record.user === 'string' && record.user.trim() !== '') entry.user = record.user.trim()
    if (typeof record.identityFile === 'string' && record.identityFile.trim() !== '') {
      entry.identityFile = record.identityFile.trim()
    }
    if (Object.keys(entry).length > 0) result[id] = entry
  }
  return result
}

function normalizeMachineSecrets(raw: unknown): Record<string, MachineSecretRecord> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, MachineSecretRecord> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const password = (value as Record<string, unknown>).password
    if (typeof password === 'string' && password !== '') result[id] = { password }
  }
  return result
}

export class JsonFile<T> {
  constructor(
    private readonly path: string,
    private readonly fallback: () => T,
    private readonly normalize: (raw: unknown) => T,
  ) {}

  load(): T {
    try {
      if (!existsSync(this.path)) return this.fallback()
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown
      return this.normalize(raw)
    } catch {
      return this.fallback()
    }
  }

  save(value: T): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

export interface LocalStore {
  machines: JsonFile<ManualMachine[]>
  machineConfig: JsonFile<Record<string, MachineConfigRecord>>
  settings: JsonFile<Settings>
  knownHosts: JsonFile<Record<string, string>>
  ports: JsonFile<Record<string, number>>
  proxyPorts: JsonFile<Record<string, number>>
  credentialPorts: JsonFile<Record<string, number>>
  hiddenHosts: JsonFile<string[]>
  hostOrder: JsonFile<string[]>
  hostOverrides: JsonFile<Record<string, HostOverride>>
  machineSecrets: JsonFile<Record<string, MachineSecretRecord>>
}

function normalizeHostIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids = raw
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
  return [...new Set(ids)]
}

function asArray<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : []
}

function normalizeSettings(raw: unknown): Settings {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_SETTINGS }
  const r = raw as Record<string, unknown>
  const defaultConflictPolicy: ConflictPolicy =
    r.defaultConflictPolicy === 'overwriteRemote' ? 'overwriteRemote' : 'keepRemote'
  const windowMode: WindowMode =
    r.windowMode === 'overlay' || r.windowMode === 'external-browser' ? r.windowMode : 'auto'
  return {
    defaultSyncConfig: typeof r.defaultSyncConfig === 'boolean' ? r.defaultSyncConfig : DEFAULT_SETTINGS.defaultSyncConfig,
    defaultSyncData: typeof r.defaultSyncData === 'boolean' ? r.defaultSyncData : DEFAULT_SETTINGS.defaultSyncData,
    defaultConflictPolicy,
    windowMode,
    remoteRoot: typeof r.remoteRoot === 'string' && r.remoteRoot.trim() !== '' ? r.remoteRoot.trim() : DEFAULT_SETTINGS.remoteRoot,
    profileName:
      typeof r.profileName === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(r.profileName.trim())
        ? r.profileName.trim()
        : DEFAULT_SETTINGS.profileName,
    installStrategy: r.installStrategy === 'existing' ? 'existing' : 'auto',
    dshVersionOverride: typeof r.dshVersionOverride === 'string' ? r.dshVersionOverride.trim() : '',
  }
}

export function createLocalStore(dataDir: string): LocalStore {
  return {
    machines: new JsonFile<ManualMachine[]>(join(dataDir, 'machines.json'), () => [], (raw) => asArray<ManualMachine>(raw)),
    machineConfig: new JsonFile<Record<string, MachineConfigRecord>>(
      join(dataDir, 'machine-config.json'),
      () => ({}),
      (raw) => {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
        const result: Record<string, MachineConfigRecord> = {}
        for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
          if (value === null || typeof value !== 'object') continue
          const record = value as Record<string, unknown>
          const entry: MachineConfigRecord = {}
          if (record.installNetwork === 'direct' || record.installNetwork === 'tunnel') entry.installNetwork = record.installNetwork
          if (typeof record.npmRegistry === 'string' && record.npmRegistry.trim() !== '') entry.npmRegistry = record.npmRegistry.trim()
          if (typeof record.nodeMirror === 'string' && record.nodeMirror.trim() !== '') entry.nodeMirror = record.nodeMirror.trim()
          if (record.envVars !== null && typeof record.envVars === 'object' && !Array.isArray(record.envVars)) {
            const envVars: Record<string, string> = {}
            for (const [key, value] of Object.entries(record.envVars as Record<string, unknown>)) {
              const name = key.trim()
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === 'string') envVars[name] = value
            }
            if (Object.keys(envVars).length > 0) entry.envVars = envVars
          }
          if (
            record.credentialMode === 'local-env' ||
            record.credentialMode === 'local-proxy' ||
            record.credentialMode === 'remote-native'
          ) {
            entry.credentialMode = record.credentialMode
          }
          const remoteConnection = normalizeRemoteConnectionInput(record.remoteConnection)
          if (remoteConnection.ok && remoteConnection.value !== undefined) entry.remoteConnection = remoteConnection.value
          if (record.keepRunningRuntime === true) entry.keepRunningRuntime = true
          if (Object.keys(entry).length > 0) result[id] = entry
        }
        return result
      },
    ),
    settings: new JsonFile<Settings>(join(dataDir, 'settings.json'), () => ({ ...DEFAULT_SETTINGS }), normalizeSettings),
    knownHosts: new JsonFile<Record<string, string>>(
      join(dataDir, 'known-hosts.json'),
      () => ({}),
      (raw) => (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, string>) : {}),
    ),
    ports: new JsonFile<Record<string, number>>(
      join(dataDir, 'ports.json'),
      () => ({}),
      (raw) =>
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? Object.fromEntries(
              Object.entries(raw as Record<string, unknown>).filter(
                (entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0,
              ),
            )
          : {},
    ),
    proxyPorts: new JsonFile<Record<string, number>>(
      join(dataDir, 'proxy-ports.json'),
      () => ({}),
      (raw) =>
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? Object.fromEntries(
              Object.entries(raw as Record<string, unknown>).filter(
                (entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0,
              ),
            )
          : {},
    ),
    credentialPorts: new JsonFile<Record<string, number>>(
      join(dataDir, 'credential-ports.json'),
      () => ({}),
      (raw) =>
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? Object.fromEntries(
              Object.entries(raw as Record<string, unknown>).filter(
                (entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0,
              ),
            )
          : {},
    ),
    hiddenHosts: new JsonFile<string[]>(join(dataDir, 'hidden-hosts.json'), () => [], normalizeHostIds),
    hostOrder: new JsonFile<string[]>(join(dataDir, 'host-order.json'), () => [], normalizeHostIds),
    hostOverrides: new JsonFile<Record<string, HostOverride>>(
      join(dataDir, 'host-overrides.json'),
      () => ({}),
      normalizeHostOverrides,
    ),
    machineSecrets: new JsonFile<Record<string, MachineSecretRecord>>(
      join(dataDir, 'machine-secrets.json'),
      () => ({}),
      normalizeMachineSecrets,
    ),
  }
}

export { normalizeSettings }
