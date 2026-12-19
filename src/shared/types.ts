export type ConflictPolicy = 'keepRemote' | 'overwriteRemote'
export type CredentialMode = 'remote-native' | 'local-env' | 'local-proxy'

/** Default host credential source: local credential proxy (real credentials never leave this machine). */
export const DEFAULT_CREDENTIAL_MODE: CredentialMode = 'local-proxy'
export type WindowMode = 'auto' | 'overlay' | 'external-browser'

export type InstallNetwork = 'tunnel' | 'direct'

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

export type MachineOwnership = 'managed' | 'attached'

export interface AttachSshConfig {
  host: string
  port: number
  user: string
  identityFile?: string
}

export type AttachCarrierConfig =
  | {
      kind: 'ssh-tcp'
      /** Target host resolved on the SSH server side. */
      targetHost: string
      targetPort: number
    }
  | {
      kind: 'local-tcp'
      /** Always connects to local 127.0.0.1:targetPort. */
      targetPort: number
    }
  | {
      kind: 'docker-exec'
      via: 'ssh' | 'local'
      container: string
      /** Address inside the container's network namespace; defaults to 127.0.0.1. */
      targetHost?: string
      targetPort: number
      nodePath?: string
    }

export interface AttachHostRecord {
  id: string
  name: string
  createdAt: number
  /** Required for ssh-tcp and docker-exec via ssh. */
  ssh?: AttachSshConfig
  carrier: AttachCarrierConfig
  /** Optional DSH_HOME inside the carrier namespace, used only for read-only workspace listing. */
  dshHome?: string
}

export interface AttachHostInput {
  name?: string
  ssh?: Partial<AttachSshConfig>
  carrier: AttachCarrierConfig
  dshHome?: string
  /** Write-only: new launch token or a full launch URL containing ?token=. */
  token?: string
  launchUrl?: string
  password?: string
  clearToken?: boolean
  clearPassword?: boolean
}

export type DockerDiscoveryReason =
  | 'DOCKER_CLI_UNAVAILABLE'
  | 'DOCKER_DAEMON_UNAVAILABLE'
  | 'DOCKER_PERMISSION_DENIED'
  | 'DOCKER_TIMEOUT'
  | 'DOCKER_SCAN_FAILED'
  | 'SSH_UNREACHABLE'
  | 'SSH_AUTH_FAILED'

export interface DockerContainerCandidate {
  id: string
  shortId: string
  name: string
  image: string
  state: string
  status: string
  ports: string
}

export interface DockerDiscoveryResult {
  available: boolean
  containers: DockerContainerCandidate[]
  reason?: DockerDiscoveryReason
  message?: string
}

export interface RemoteDockerScanInput {
  ssh?: Partial<AttachSshConfig>
  password?: string
  attachHostId?: string
}

export type DockerRuntimeMissingField = 'token' | 'dshHome'

/** One-shot detection result for the write-only attach form; never persisted by the detection call. */
export interface DockerRuntimeDetectionResult {
  found: boolean
  /** Present only in the same-origin response to the explicit detect action, for direct form autofill. */
  token?: string
  dshHome?: string
  targetHost?: string
  targetPort?: number
  missing: DockerRuntimeMissingField[]
  message?: string
}

export interface DockerRuntimeDetectionInput {
  via: 'local' | 'ssh'
  container: string
  ssh?: Partial<AttachSshConfig>
  password?: string
  attachHostId?: string
}

export interface MachineInfo {
  id: string
  name: string
  host: string
  port: number
  user: string
  identityFile?: string
  source: 'ssh-config' | 'manual' | 'wsl' | 'attach'
  ownership: MachineOwnership
  /** WSL distribution name when source === 'wsl'. */
  distro?: string
  /** Present when source === 'attach'. Never contains secrets. */
  attach?: { carrier: AttachCarrierConfig; dshHome?: string }
  /** An attach host has a saved launch token (the token itself is never returned to clients). */
  hasToken?: boolean
  localPort?: number
  installNetwork: InstallNetwork
  npmRegistry?: string
  nodeMirror?: string
  envVars?: Record<string, string>
  credentialMode: CredentialMode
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
  /** True when the plan targets an attached external runtime. */
  external?: boolean
}

export interface ApplyRequest {
  /** Stored plan to execute; when present it owns the machine, plugin selections and conflict policy. */
  planId?: string
  plugins: PlanSelection[]
  conflictPolicy: ConflictPolicy
  /** Explicit user confirmation required for mutating an attached external runtime. */
  confirmExternal?: boolean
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
  attached?: boolean
  workspace?: { id: string; title: string; path: string }
}

export interface UiEvent {
  seq: number
  type: 'open-remote'
  payload: UiOpenRemotePayload
  createdAt: number
  /** Events past this epoch ms are ignored by the client (stale replay after reconnect). */
  expiresAt: number
}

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
