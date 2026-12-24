export type ConflictPolicy = 'keepRemote' | 'overwriteRemote'
export type CredentialMode = 'remote-native' | 'local-env' | 'local-proxy'

/** Default host credential source: local credential proxy (real credentials never leave this machine). */
export const DEFAULT_CREDENTIAL_MODE: CredentialMode = 'local-proxy'
export type WindowMode = 'auto' | 'overlay' | 'external-browser'

export type InstallNetwork = 'tunnel' | 'direct'

/** Default listener/advertised port when remote connection is enabled without an explicit port. */
export const DEFAULT_REMOTE_CONNECTION_PORT = 3080

/** Per-machine DSH Web remote connection settings (plain HTTP; no TLS or reverse proxy). */
export interface RemoteConnectionConfig {
  enabled: boolean
  /** Remote NIC IPv4 or IPv6 address the managed DSH listener binds to. */
  bindHost?: string
  /** Optional advertised IPv4, IPv6 or DNS host when it differs from the bind address. */
  publicHost?: string
  /** Optional fixed listener/advertised port; defaults to 3080 when enabled. */
  port?: number
}

/** Effective launch target derived from a validated remote-connection configuration. */
export interface RemoteConnectionTarget {
  bindHost: string
  port: number
  publicHost?: string
}

export interface RemoteNetworkAddress {
  name: string
  address: string
}

export interface Settings {
  defaultSyncConfig: boolean
  defaultSyncData: boolean
  defaultConflictPolicy: ConflictPolicy
  windowMode: WindowMode
  remoteRoot: string
  profileName: string
  installStrategy: 'auto' | 'existing'
  dshVersionOverride: string
}

/** Per-machine configuration (npm install network + model credential source). */
export interface MachineConfig {
  installNetwork: InstallNetwork
  /** Optional npm registry mirror; empty means the default registry. */
  npmRegistry?: string
  /** Optional Node.js download mirror base URL (layout `<base>/v<version>/<file>`); empty means the built-in sources. */
  nodeMirror?: string
  /** Custom environment variables injected into the remote DSH runtime launch (plugin-managed variables win). */
  envVars?: Record<string, string>
  credentialMode: CredentialMode
  /** Optional DSH Web remote connection listener; absent means loopback-only. */
  remoteConnection?: RemoteConnectionConfig
  /** Keep an already running remote runtime on connect instead of restarting it for changed settings. */
  keepRunningRuntime?: boolean
}

export interface ManualMachine {
  id: string
  name: string
  host: string
  port: number
  user: string
  identityFile?: string
  localPort?: number
  createdAt: number
}

export interface MachineInfo {
  id: string
  name: string
  host: string
  port: number
  user: string
  identityFile?: string
  source: 'ssh-config' | 'manual' | 'wsl'
  /** WSL distribution name when source === 'wsl'. */
  distro?: string
  localPort?: number
  installNetwork: InstallNetwork
  npmRegistry?: string
  nodeMirror?: string
  envVars?: Record<string, string>
  credentialMode: CredentialMode
  remoteConnection?: RemoteConnectionConfig
  /** Keep an already running remote runtime on connect instead of restarting it for changed settings. */
  keepRunningRuntime?: boolean
  /** Hidden from the host list; the host remains usable and can be shown again. */
  hidden?: boolean
  /** An SSH password is saved locally (the password itself is never returned to clients). */
  hasPassword?: boolean
}

export interface MachineConnectionPatch {
  name?: string
  host?: string
  port?: number
  user?: string
  identityFile?: string
  /** New SSH password; empty string clears the saved password, omitted keeps it. */
  password?: string
}

export interface MachineAddInput extends MachineConnectionPatch {
  host: string
  port: number
  user: string
  installNetwork?: InstallNetwork
  npmRegistry?: string
  nodeMirror?: string
  envVars?: Record<string, string>
  credentialMode?: CredentialMode
  remoteConnection?: RemoteConnectionConfig
  keepRunningRuntime?: boolean
}

export interface RemoteWorkspaceInfo {
  id: string
  title: string
  path: string
  sessionCount: number
  updatedAt?: string
}

/** Availability of a local API-key credential for local-env / local-proxy modes (never echoes secrets). */
export interface CredentialStatus {
  provider: string
  available: boolean
  kind?: 'api-key' | 'account'
  source?: string
  /** A local DeepSeek account sign-in exists even though it cannot be used by the requested mode (local-env). */
  accountAvailable?: boolean
  /** Locally configured third-party model provider ids (`llm-pi-ai`), proxied or injected by credential mode. */
  modelProviders?: string[]
}

export type MachineState =
  | 'disconnected'
  | 'checking'
  | 'provisioning'
  | 'starting'
  | 'tunnelling'
  | 'connected'
  | 'failed'

export interface MachineStatus {
  machineId: string
  state: MachineState
  message?: string
  localPort?: number
  remotePort?: number
  runtimeVersion?: string
  updatedAt: number
}

export interface LocalBundleInfo {
  name: string
  title: string
  description: string
  version: string
  enabled: boolean
  installed: boolean
  availability: string
  official: boolean
  removable: boolean
  source?: string
  error?: string
  hasLocalDir: boolean
  isSelf: boolean
}

export interface RemoteBundleInfo {
  name: string
  version?: string
  enabled: boolean
  installed: boolean
  description?: string
  error?: string
  official?: boolean
  removable?: boolean
}

export type PluginRowStatus =
  | 'not-installed'
  | 'installed'
  | 'version-mismatch'
  | 'disabled'
  | 'remote-only'
  | 'core'
  | 'self'
  | 'error'

export interface PluginRow {
  name: string
  title: string
  description: string
  local?: LocalBundleInfo
  remote?: RemoteBundleInfo
  status: PluginRowStatus
}

export interface ConfigEntryPreview {
  key: string
  yaml: string
}

export interface DataFilePreview {
  path: string
  size: number
  sqlite: boolean
  skipped?: string
}

export interface PlanItem {
  name: string
  action: 'install' | 'update' | 'sync' | 'uninstall' | 'none'
  localVersion?: string
  remoteVersion?: string
  notes: string[]
  configEntries: ConfigEntryPreview[]
  dataFiles: DataFilePreview[]
  dataTotalBytes: number
  canInstall: boolean
}

export interface PlanSelection {
  name: string
  action: 'install' | 'update' | 'sync' | 'uninstall'
  syncConfig: boolean
  syncData: boolean
}

export interface PlanRequest {
  plugins: PlanSelection[]
  conflictPolicy: ConflictPolicy
}

export interface PlanResult {
  machineId: string
  conflictPolicy: ConflictPolicy
  items: PlanItem[]
  warnings: string[]
  planId: string
  /** Epoch ms after which the stored plan is rejected and must be regenerated. */
  expiresAt: number
}

export interface ApplyRequest {
  /** Stored plan to execute; when present it owns the machine, plugin selections and conflict policy. */
  planId?: string
  plugins: PlanSelection[]
  conflictPolicy: ConflictPolicy
}

export interface OpStep {
  id: string
  label: string
  state: 'pending' | 'running' | 'done' | 'error' | 'skipped'
  detail?: string
}

export interface OperationSnapshot {
  opId: string
  kind: 'connect' | 'apply' | 'restart' | 'stop' | 'disconnect'
  machineId?: string
  title: string
  state: 'running' | 'done' | 'error'
  steps: OpStep[]
  logs: string[]
  error?: string
  /** Stable error code for conditions the client must recognize (e.g. BUILD_APPROVAL_REQUIRED). */
  errorCode?: string
  startedAt: number
  finishedAt?: number
  result?: Record<string, unknown>
}

export interface ApiErrorBody {
  code: string
  message: string
  detail?: unknown
}

export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: ApiErrorBody }

export interface MachineStateView {
  machines: (MachineInfo & { status: MachineStatus })[]
  settings: Settings
  localBundles: LocalBundleInfo[]
  localBundlesError?: string
  dshVersion: string
}

export interface RemotePluginsView {
  machineId: string
  local: LocalBundleInfo[]
  remote: RemoteBundleInfo[]
  rows: PluginRow[]
  remoteConnected: boolean
}

export interface OpenWindowResult {
  machineId: string
  url: string
  localPort: number
}

export interface UiOpenRemotePayload {
  machineId: string
  name: string
  /** Authenticated local tunnel URL (contains the launch token); only travels over the local /api channel. */
  url: string
  localPort: number
  windowMode: WindowMode
  workspace?: { id: string; title: string; path: string }
}

export interface UiCloseRemotePayload {
  machineId: string
}

export interface UiOpenRemoteEvent {
  seq: number
  type: 'open-remote'
  payload: UiOpenRemotePayload
  createdAt: number
  /** Events past this epoch ms are ignored by the client (stale replay after reconnect). */
  expiresAt: number
}

export interface UiCloseRemoteEvent {
  seq: number
  type: 'close-remote'
  payload: UiCloseRemotePayload
  createdAt: number
  /** Events past this epoch ms are ignored by the client (stale replay after reconnect). */
  expiresAt: number
}

export type UiEvent = UiOpenRemoteEvent | UiCloseRemoteEvent

export interface UiEventsResponse {
  cursor: number
  events: UiEvent[]
}

export interface LocalPickFile {
  name: string
  type: string
  size: number
  relativePath?: string
}

export interface LocalPickResponse {
  cancelled: boolean
  pickId?: string
  files: LocalPickFile[]
}

export interface LocalPickChunkResponse {
  data: string
  nextOffset: number
  eof: boolean
}

export const ROUTE_PREFIX = '/api/dsh-remote-workspace'
export const LOCALE_HEADER = 'x-drw-locale'
export const PLUGIN_NAME = '@x-man007/dsh-remote-workspace'
export const PANEL_ID = 'dsh-remote-workspace'
export const REMOTE_DSH_VERSION = '0.3.0-rc.3'
export const REMOTE_NODE_VERSION = '24.22.3'
export const REMOTE_PNPM_VERSION = '11.28.5'
