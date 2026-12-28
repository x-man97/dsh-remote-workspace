import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react'

import type {
  CredentialMode,
  CredentialStatus,
  InstallNetwork,
  MachineConnectionPatch,
  MachineInfo,
  MachineState,
  MachineStateView,
  MachineStatus,
  RemoteConnectionConfig,
  RemoteNetworkAddress,
  RemoteWorkspaceInfo,
} from '../shared/types'
import { apiGet, apiPost } from './api'
import { DEFAULT_CREDENTIAL_MODE, DEFAULT_REMOTE_CONNECTION_PORT } from '../shared/types'
import { moveHostId, type HostDropPosition } from '../shared/host-order'
import { formatAuthority, remoteConnectionOrigin } from '../shared/remote-connection'
import { workspaceMachineIdsToLoad } from '../shared/workspace-state'
import { useI18n, type I18nKey } from './i18n'

const STATE_KEY: Record<MachineState, I18nKey> = {
  disconnected: 'state.disconnected',
  checking: 'state.checking',
  provisioning: 'state.provisioning',
  starting: 'state.starting',
  tunnelling: 'state.tunnelling',
  connected: 'state.connected',
  failed: 'state.failed',
}

const CREDENTIAL_SHORT_KEY: Record<CredentialMode, I18nKey> = {
  'remote-native': 'credential.short.remoteNative',
  'local-env': 'credential.short.localEnv',
  'local-proxy': 'credential.short.localProxy',
}

const CREDENTIAL_HINT_KEY: Record<CredentialMode, I18nKey> = {
  'remote-native': 'settings.credentials.hint.remoteNative',
  'local-env': 'settings.credentials.hint.localEnv',
  'local-proxy': 'settings.credentials.hint.localProxy',
}

const CREDENTIAL_WARN_KEY: Record<CredentialMode, I18nKey> = {
  'remote-native': 'settings.credentials.warn.remoteNative',
  'local-env': 'settings.credentials.warn.localEnv',
  'local-proxy': 'settings.credentials.warn.localProxy',
}

function stateTone(state: MachineState): string {
  if (state === 'connected') return 'ok'
  if (state === 'failed') return 'danger'
  if (state === 'disconnected') return ''
  return 'warn'
}

interface RemoteWsState {
  loading?: boolean
  data?: RemoteWorkspaceInfo[]
  error?: string
}

interface EnvVarRow {
  key: string
  value: string
}

interface MachineOptionsValue {
  installNetwork: InstallNetwork
  npmRegistry: string
  nodeMirror: string
  credentialMode: CredentialMode
  envVars: EnvVarRow[]
  keepRunningRuntime: boolean
}

interface RemoteConnectionValue {
  enabled: boolean
  bindHost: string
  publicHost: string
  port: string
}

function remoteConnectionValueFrom(config: RemoteConnectionConfig | undefined): RemoteConnectionValue {
  return {
    enabled: config?.enabled === true,
    bindHost: config?.bindHost ?? '',
    publicHost: config?.publicHost ?? '',
    port: config?.port === undefined ? '' : String(config.port),
  }
}

function remoteConnectionConfigFrom(
  value: RemoteConnectionValue,
  invalidPortMessage: string,
): RemoteConnectionConfig {
  if (!value.enabled) return { enabled: false }
  const portText = value.port.trim()
  let port: number | undefined
  if (portText !== '') {
    port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(invalidPortMessage)
  }
  const bindHost = value.bindHost.trim()
  const publicHost = value.publicHost.trim()
  return {
    enabled: true,
    ...(bindHost === '' ? {} : { bindHost }),
    ...(publicHost === '' ? {} : { publicHost }),
    ...(port === undefined ? {} : { port }),
  }
}

function envVarsToRows(envVars: Record<string, string> | undefined): EnvVarRow[] {
  return Object.entries(envVars ?? {}).map(([key, value]) => ({ key, value }))
}

function envRowsToRecord(rows: EnvVarRow[]): Record<string, string> {
  const record: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (key !== '') record[key] = row.value
  }
  return record
}

function MachineOptionsFields(props: {
  idPrefix: string
  value: MachineOptionsValue
  onChange: (next: MachineOptionsValue) => void
}): ReactElement {
  const t = useI18n()
  const { value, onChange } = props
  const [credentialStatus, setCredentialStatus] = useState<CredentialStatus | undefined>()

  useEffect(() => {
    if (value.credentialMode === 'remote-native') {
      setCredentialStatus(undefined)
      return
    }
    let cancelled = false
    setCredentialStatus(undefined)
    apiGet<CredentialStatus>(`/credentials/status?mode=${encodeURIComponent(value.credentialMode)}`)
      .then((status) => {
        if (!cancelled) setCredentialStatus(status)
      })
      .catch(() => {
        if (!cancelled) setCredentialStatus(undefined)
      })
    return () => {
      cancelled = true
    }
  }, [value.credentialMode])

  const modelProviders = credentialStatus?.modelProviders ?? []
  return (
    <>
      <div className="drw-panel-title">{t('config.network')}</div>
      <div className="drw-field">
        <label htmlFor={`${props.idPrefix}-network`}>{t('network.mode')}</label>
        <select
          id={`${props.idPrefix}-network`}
          className="drw-select"
          value={value.installNetwork}
          onChange={(event) =>
            onChange({ ...value, installNetwork: event.target.value === 'tunnel' ? 'tunnel' : 'direct' })
          }
        >
          <option value="direct">{t('network.direct')}</option>
          <option value="tunnel">{t('network.tunnel')}</option>
        </select>
      </div>
      <div className="drw-field">
        <label htmlFor={`${props.idPrefix}-registry`}>{t('network.registry')}</label>
        <input
          id={`${props.idPrefix}-registry`}
          className="drw-input drw-mono"
          value={value.npmRegistry}
          onChange={(event) => onChange({ ...value, npmRegistry: event.target.value })}
          placeholder="https://registry.npmmirror.com"
        />
        <span className="drw-hint">{t('network.registryHint')}</span>
      </div>
      <div className="drw-field">
        <label htmlFor={`${props.idPrefix}-node-mirror`}>{t('network.nodeMirror')}</label>
        <input
          id={`${props.idPrefix}-node-mirror`}
          className="drw-input drw-mono"
          value={value.nodeMirror}
          onChange={(event) => onChange({ ...value, nodeMirror: event.target.value })}
          placeholder="https://npmmirror.com/mirrors/node"
        />
        <span className="drw-hint">{t('network.nodeMirrorHint')}</span>
      </div>

      <div className="drw-panel-title" style={{ marginTop: 14 }}>
        {t('settings.credentials.title')}
      </div>
      <div className="drw-field">
        <label htmlFor={`${props.idPrefix}-credential`}>{t('settings.credentials.source')}</label>
        <select
          id={`${props.idPrefix}-credential`}
          className="drw-select"
          value={value.credentialMode}
          onChange={(event) => onChange({ ...value, credentialMode: event.target.value as CredentialMode })}
        >
          <option value="local-env">{t('settings.credentials.localEnv')}</option>
          <option value="remote-native">{t('settings.credentials.remoteNative')}</option>
          <option value="local-proxy">{t('settings.credentials.localProxy')}</option>
        </select>
        {value.credentialMode !== 'remote-native' && (
          <>
            <span
              className="drw-hint"
              style={
                credentialStatus !== undefined &&
                !credentialStatus.available &&
                modelProviders.length === 0
                  ? { color: 'var(--drw-danger)' }
                  : undefined
              }
            >
              {credentialStatus === undefined
                ? t('settings.credentials.statusLoading')
                : credentialStatus.available
                  ? t('settings.credentials.available', {
                      provider: credentialStatus.provider,
                      source: credentialStatus.source ?? '',
                    })
                  : credentialStatus.accountAvailable === true
                    ? t('settings.credentials.accountNeedsProxy', { provider: credentialStatus.provider })
                    : modelProviders.length > 0
                      ? t('settings.credentials.deepseekMissingWithProviders')
                      : t('settings.credentials.unavailable', { provider: credentialStatus.provider })}
            </span>
            {modelProviders.length > 0 && (
              <span className="drw-hint">
                {t('settings.credentials.modelProviders', { providers: modelProviders.join(', ') })}
              </span>
            )}
          </>
        )}
        <span className="drw-hint">{t(CREDENTIAL_HINT_KEY[value.credentialMode])}</span>
        <span className="drw-warnish">{t(CREDENTIAL_WARN_KEY[value.credentialMode])}</span>
      </div>

      <div className="drw-panel-title" style={{ marginTop: 14 }}>
        {t('network.envVars')}
      </div>
      <div className="drw-field">
        <span className="drw-hint">{t('network.envVarsHint')}</span>
        {value.envVars.map((row, index) => (
          <div key={index} className="drw-env-row">
            <input
              className="drw-input drw-mono"
              value={row.key}
              placeholder="NODE_OPTIONS"
              onChange={(event) =>
                onChange({
                  ...value,
                  envVars: value.envVars.map((item, i) => (i === index ? { ...item, key: event.target.value } : item)),
                })
              }
            />
            <input
              className="drw-input drw-mono"
              value={row.value}
              placeholder="--report-exclude-network"
              onChange={(event) =>
                onChange({
                  ...value,
                  envVars: value.envVars.map((item, i) => (i === index ? { ...item, value: event.target.value } : item)),
                })
              }
            />
            <button
              type="button"
              className="drw-btn drw-btn-sm drw-btn-ghost"
              title={t('network.envVarRemove')}
              onClick={() => onChange({ ...value, envVars: value.envVars.filter((_, i) => i !== index) })}
            >
              ✕
            </button>
          </div>
        ))}
        <div>
          <button
            type="button"
            className="drw-btn drw-btn-sm"
            onClick={() => onChange({ ...value, envVars: [...value.envVars, { key: '', value: '' }] })}
          >
            {t('network.envVarAdd')}
          </button>
        </div>
      </div>

      <div className="drw-panel-title" style={{ marginTop: 14 }}>
        {t('config.runtimeTitle')}
      </div>
      <div className="drw-field">
        <label className="drw-check">
          <input
            id={`${props.idPrefix}-keep-running`}
            type="checkbox"
            checked={value.keepRunningRuntime}
            onChange={(event) => onChange({ ...value, keepRunningRuntime: event.target.checked })}
          />
          {t('config.keepRunningRuntime')}
        </label>
        <span className="drw-hint">{t('config.keepRunningRuntimeHint')}</span>
      </div>
    </>
  )
}

function RemoteConnectionFields(props: {
  idPrefix: string
  value: RemoteConnectionValue
  onChange: (next: RemoteConnectionValue) => void
  supported: boolean
  fetchAddresses: () => Promise<RemoteNetworkAddress[]>
  autoLoad?: boolean
}): ReactElement {
  const t = useI18n()
  const { value, onChange, supported } = props
  const [addresses, setAddresses] = useState<RemoteNetworkAddress[]>([])
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | undefined>()

  const loadAddresses = async (): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      setAddresses(await props.fetchAddresses())
      setLoaded(true)
    } catch (reason) {
      setLoaded(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (supported && props.autoLoad === true) void loadAddresses()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported, props.autoLoad])

  const previewHost = value.publicHost.trim() || value.bindHost.trim()
  const port = value.port.trim() === '' ? DEFAULT_REMOTE_CONNECTION_PORT : Number(value.port)
  const previewUrl =
    supported &&
    value.enabled &&
    value.bindHost.trim() !== '' &&
    previewHost !== '' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
      ? `http://${formatAuthority(previewHost, port)}`
      : undefined

  return (
    <>
      <div className="drw-panel-title" style={{ marginTop: 14 }}>
        {t('config.remoteConnection.title')}
      </div>
      {!supported ? (
        <div className="drw-field">
          <span className="drw-hint">{t('config.remoteConnection.wslUnsupported')}</span>
        </div>
      ) : (
        <>
          <div className="drw-field">
            <span className="drw-hint">{t('config.remoteConnection.hint')}</span>
            <label className="drw-check">
              <input
                type="checkbox"
                checked={value.enabled}
                onChange={(event) => onChange({ ...value, enabled: event.target.checked })}
              />
              {t('config.remoteConnection.enabled')}
            </label>
            {value.enabled && <span className="drw-warnish">{t('config.remoteConnection.warning')}</span>}
          </div>
          {value.enabled && (
            <>
              <div className="drw-field">
                <label htmlFor={`${props.idPrefix}-remote-bind`}>{t('config.remoteConnection.bindHost')}</label>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  {addresses.length > 0 ? (
                    <select
                      id={`${props.idPrefix}-remote-bind`}
                      className="drw-select"
                      value={value.bindHost}
                      onChange={(event) => onChange({ ...value, bindHost: event.target.value })}
                    >
                      <option value="">{t('config.remoteConnection.bindHostPlaceholder')}</option>
                      {value.bindHost !== '' &&
                        !addresses.some((item) => item.address === value.bindHost) && (
                          <option value={value.bindHost}>
                            {t('config.remoteConnection.currentAddress', { address: value.bindHost })}
                          </option>
                        )}
                      {addresses.map((item) => (
                        <option key={`${item.name}:${item.address}`} value={item.address}>
                          {`${item.name} · ${item.address}`}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id={`${props.idPrefix}-remote-bind`}
                      className="drw-input drw-mono"
                      value={value.bindHost}
                      onChange={(event) => onChange({ ...value, bindHost: event.target.value })}
                      placeholder={t('config.remoteConnection.bindHostPlaceholder')}
                    />
                  )}
                  <button
                    type="button"
                    className="drw-btn drw-btn-sm"
                    onClick={() => { void loadAddresses() }}
                    disabled={loading}
                    style={{ flex: 'none' }}
                  >
                    {loading
                      ? t('config.remoteConnection.addressesLoading')
                      : t('config.remoteConnection.refreshAddresses')}
                  </button>
                </div>
                <span className="drw-hint">{t('config.remoteConnection.bindHostHint')}</span>
                {error !== undefined ? (
                  <span className="drw-warnish">{error}</span>
                ) : loaded && addresses.length === 0 ? (
                  <span className="drw-hint">{t('config.remoteConnection.addressesEmpty')}</span>
                ) : null}
              </div>
              <div className="drw-grid">
                <div className="drw-field">
                  <label htmlFor={`${props.idPrefix}-remote-public`}>{t('config.remoteConnection.publicHost')}</label>
                  <input
                    id={`${props.idPrefix}-remote-public`}
                    className="drw-input drw-mono"
                    value={value.publicHost}
                    onChange={(event) => onChange({ ...value, publicHost: event.target.value })}
                    placeholder={t('config.remoteConnection.publicHostPlaceholder')}
                  />
                  <span className="drw-hint">{t('config.remoteConnection.publicHostHint')}</span>
                </div>
                <div className="drw-field">
                  <label htmlFor={`${props.idPrefix}-remote-port`}>{t('config.remoteConnection.port')}</label>
                  <input
                    id={`${props.idPrefix}-remote-port`}
                    className="drw-input drw-mono"
                    inputMode="numeric"
                    value={value.port}
                    onChange={(event) => onChange({ ...value, port: event.target.value })}
                    placeholder={t('config.remoteConnection.portPlaceholder')}
                  />
                  <span className="drw-hint">{t('config.remoteConnection.portHint')}</span>
                </div>
              </div>
              {previewUrl !== undefined && (
                <div className="drw-field">
                  <span className="drw-hint">{t('config.remoteConnection.preview', { url: previewUrl })}</span>
                </div>
              )}
            </>
          )}
        </>
      )}
    </>
  )
}

function AddMachineForm(props: {
  onSubmit: (input: {
    name?: string
    host: string
    port: number
    user: string
    identityFile?: string
    password?: string
    installNetwork: InstallNetwork
    npmRegistry?: string
    nodeMirror?: string
    envVars?: Record<string, string>
    credentialMode: CredentialMode
    remoteConnection: RemoteConnectionConfig
    keepRunningRuntime: boolean
  }) => Promise<void>
  onCancel?: () => void
  onToast: (message: string) => void
}): ReactElement {
  const t = useI18n()
  const [name, setName] = useState('')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [user, setUser] = useState('')
  const [identityFile, setIdentityFile] = useState('')
  const [password, setPassword] = useState('')
  const [options, setOptions] = useState<MachineOptionsValue>({
    installNetwork: 'direct',
    npmRegistry: '',
    nodeMirror: '',
    credentialMode: DEFAULT_CREDENTIAL_MODE,
    envVars: [],
    keepRunningRuntime: false,
  })
  const [remoteConnection, setRemoteConnection] = useState<RemoteConnectionValue>(() =>
    remoteConnectionValueFrom(undefined),
  )
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    setError(undefined)
    setBusy(true)
    try {
      const trimmedRegistry = options.npmRegistry.trim()
      const trimmedNodeMirror = options.nodeMirror.trim()
      const envVars = envRowsToRecord(options.envVars)
      const remoteConnectionConfig = remoteConnectionConfigFrom(remoteConnection, t('config.invalidPort'))
      await props.onSubmit({
        ...(name.trim() === '' ? {} : { name: name.trim() }),
        host: host.trim(),
        port: Number(port),
        user: user.trim(),
        ...(identityFile.trim() === '' ? {} : { identityFile: identityFile.trim() }),
        ...(password === '' ? {} : { password }),
        installNetwork: options.installNetwork,
        ...(trimmedRegistry === '' ? {} : { npmRegistry: trimmedRegistry }),
        ...(trimmedNodeMirror === '' ? {} : { nodeMirror: trimmedNodeMirror }),
        ...(Object.keys(envVars).length === 0 ? {} : { envVars }),
        credentialMode: options.credentialMode,
        remoteConnection: remoteConnectionConfig,
        keepRunningRuntime: options.keepRunningRuntime,
      })
      setName('')
      setHost('')
      setPort('22')
      setUser('')
      setIdentityFile('')
      setPassword('')
      setOptions({
        installNetwork: 'direct',
        npmRegistry: '',
        nodeMirror: '',
        credentialMode: DEFAULT_CREDENTIAL_MODE,
        envVars: [],
        keepRunningRuntime: false,
      })
      setRemoteConnection(remoteConnectionValueFrom(undefined))
      props.onToast(t('addMachine.added'))
      props.onCancel?.()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="drw-panel">
      <div className="drw-panel-title">{t('addMachine.title')}</div>
      <div className="drw-grid">
        <div className="drw-field">
          <label>{t('addMachine.host')}</label>
          <input className="drw-input" value={host} onChange={(event) => setHost(event.target.value)} placeholder={t('addMachine.hostPlaceholder')} />
        </div>
        <div className="drw-field">
          <label>{t('addMachine.user')}</label>
          <input className="drw-input" value={user} onChange={(event) => setUser(event.target.value)} placeholder="dev" />
        </div>
        <div className="drw-field">
          <label>{t('addMachine.port')}</label>
          <input className="drw-input" value={port} onChange={(event) => setPort(event.target.value)} placeholder="22" />
        </div>
        <div className="drw-field">
          <label>{t('addMachine.name')}</label>
          <input className="drw-input" value={name} onChange={(event) => setName(event.target.value)} placeholder={t('addMachine.namePlaceholder')} />
        </div>
        <div className="drw-field" style={{ gridColumn: '1 / -1' }}>
          <label>{t('addMachine.identityFile')}</label>
          <input className="drw-input drw-mono" value={identityFile} onChange={(event) => setIdentityFile(event.target.value)} placeholder={t('addMachine.identityFilePlaceholder')} />
        </div>
        <div className="drw-field" style={{ gridColumn: '1 / -1' }}>
          <label>{t('addMachine.password')}</label>
          <input
            type="password"
            autoComplete="new-password"
            className="drw-input"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder={t('addMachine.passwordPlaceholder')}
          />
        </div>
      </div>
      <details className="drw-advanced">
        <summary>{t('addMachine.advanced')}</summary>
        <MachineOptionsFields idPrefix="drw-add" value={options} onChange={setOptions} />
        <RemoteConnectionFields
          idPrefix="drw-add"
          value={remoteConnection}
          onChange={setRemoteConnection}
          supported
          fetchAddresses={async () => {
            const result = await apiPost<{ addresses: RemoteNetworkAddress[] }>('/machines/remote-addresses/draft', {
              host: host.trim(),
              port: Number(port),
              user: user.trim(),
              ...(identityFile.trim() === '' ? {} : { identityFile: identityFile.trim() }),
              ...(password === '' ? {} : { password }),
            })
            return result.addresses
          }}
        />
      </details>
      {error !== undefined && <div className="drw-errorbox" style={{ marginTop: 6 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
        <button className="drw-btn drw-btn-primary" onClick={() => { void submit() }} disabled={busy || host.trim() === '' || user.trim() === ''}>
          {busy ? t('addMachine.adding') : t('addMachine.submit')}
        </button>
        {props.onCancel !== undefined && (
          <button className="drw-btn" onClick={props.onCancel} disabled={busy}>
            {t('common.cancel')}
          </button>
        )}
      </div>
      <div className="drw-hint" style={{ marginTop: 8 }}>
        {t('addMachine.hint')}
      </div>
    </div>
  )
}

function ConfigDialog(props: {
  machine: MachineInfo
  onClose: () => void
  onSave: (
    machineId: string,
    patch: {
      installNetwork: InstallNetwork
      npmRegistry?: string
      nodeMirror?: string
      envVars?: Record<string, string>
      credentialMode: CredentialMode
      remoteConnection: RemoteConnectionConfig
      keepRunningRuntime: boolean
      connection?: MachineConnectionPatch
    },
  ) => Promise<void>
}): ReactElement {
  const t = useI18n()
  const [name, setName] = useState(props.machine.name)
  const [host, setHost] = useState(props.machine.host)
  const [port, setPort] = useState(String(props.machine.port))
  const [user, setUser] = useState(props.machine.user)
  const [identityFile, setIdentityFile] = useState(props.machine.identityFile ?? '')
  const [password, setPassword] = useState('')
  const [clearPassword, setClearPassword] = useState(false)
  const [options, setOptions] = useState<MachineOptionsValue>({
    installNetwork: props.machine.installNetwork === 'tunnel' ? 'tunnel' : 'direct',
    npmRegistry: props.machine.npmRegistry ?? '',
    nodeMirror: props.machine.nodeMirror ?? '',
    credentialMode: props.machine.credentialMode,
    envVars: envVarsToRows(props.machine.envVars),
    keepRunningRuntime: props.machine.keepRunningRuntime === true,
  })
  const [remoteConnection, setRemoteConnection] = useState<RemoteConnectionValue>(() =>
    remoteConnectionValueFrom(props.machine.remoteConnection),
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const sshEditable = props.machine.source !== 'wsl'

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(undefined)
    try {
      let connection: MachineConnectionPatch | undefined
      if (sshEditable) {
        const next: MachineConnectionPatch = {}
        if (name.trim() !== props.machine.name) next.name = name.trim()
        if (host.trim() !== props.machine.host) next.host = host.trim()
        const portValue = Number(port)
        if (!Number.isInteger(portValue) || portValue <= 0 || portValue > 65535) {
          throw new Error(t('config.invalidPort'))
        }
        if (portValue !== props.machine.port) next.port = portValue
        if (user.trim() !== props.machine.user) next.user = user.trim()
        if (identityFile.trim() !== (props.machine.identityFile ?? '')) next.identityFile = identityFile.trim()
        if (clearPassword) next.password = ''
        else if (password !== '') next.password = password
        if (Object.keys(next).length > 0) connection = next
      }
      const trimmedRegistry = options.npmRegistry.trim()
      const trimmedNodeMirror = options.nodeMirror.trim()
      const envVars = envRowsToRecord(options.envVars)
      const remoteConnectionConfig = remoteConnectionConfigFrom(
        remoteConnection,
        t('config.invalidPort'),
      )
      await props.onSave(props.machine.id, {
        installNetwork: options.installNetwork,
        ...(trimmedRegistry === '' ? { npmRegistry: '' } : { npmRegistry: trimmedRegistry }),
        ...(trimmedNodeMirror === '' ? { nodeMirror: '' } : { nodeMirror: trimmedNodeMirror }),
        envVars,
        credentialMode: options.credentialMode,
        remoteConnection: remoteConnectionConfig,
        keepRunningRuntime: options.keepRunningRuntime,
        ...(connection === undefined ? {} : { connection }),
      })
      props.onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div
      className="drw-modal-mask"
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) props.onClose()
      }}
    >
      <div className="drw-modal" role="dialog" aria-modal="true" style={{ width: 'min(560px, 100%)' }}>
        <div className="drw-modal-head">
          <div>
            <div className="drw-modal-title">{t('config.title', { name: props.machine.name })}</div>
            <div className="drw-hint">{t('config.subtitle')}</div>
          </div>
          <button className="drw-btn drw-btn-sm drw-btn-ghost" onClick={props.onClose} disabled={saving}>
            ✕
          </button>
        </div>
        <div className="drw-modal-body">
          {sshEditable && (
            <>
              <div className="drw-panel-title">{t('config.sshTitle')}</div>
              {props.machine.source === 'ssh-config' && (
                <div className="drw-hint" style={{ marginBottom: 8 }}>
                  {t('config.sshConfigHint')}
                </div>
              )}
              <div className="drw-grid">
                <div className="drw-field">
                  <label htmlFor="drw-config-name">{t('addMachine.name')}</label>
                  <input
                    id="drw-config-name"
                    className="drw-input"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={t('addMachine.namePlaceholder')}
                  />
                </div>
                <div className="drw-field">
                  <label htmlFor="drw-config-host">{t('addMachine.host')}</label>
                  <input
                    id="drw-config-host"
                    className="drw-input"
                    value={host}
                    onChange={(event) => setHost(event.target.value)}
                    placeholder={t('addMachine.hostPlaceholder')}
                  />
                </div>
                <div className="drw-field">
                  <label htmlFor="drw-config-port">{t('addMachine.port')}</label>
                  <input
                    id="drw-config-port"
                    className="drw-input"
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                    placeholder="22"
                  />
                </div>
                <div className="drw-field">
                  <label htmlFor="drw-config-user">{t('addMachine.user')}</label>
                  <input
                    id="drw-config-user"
                    className="drw-input"
                    value={user}
                    onChange={(event) => setUser(event.target.value)}
                    placeholder="dev"
                  />
                </div>
                <div className="drw-field" style={{ gridColumn: '1 / -1' }}>
                  <label htmlFor="drw-config-identity">{t('addMachine.identityFile')}</label>
                  <input
                    id="drw-config-identity"
                    className="drw-input drw-mono"
                    value={identityFile}
                    onChange={(event) => setIdentityFile(event.target.value)}
                    placeholder={t('addMachine.identityFilePlaceholder')}
                  />
                </div>
              </div>
              <div className="drw-field">
                <label htmlFor="drw-config-password">{t('config.password')}</label>
                <input
                  id="drw-config-password"
                  type="password"
                  autoComplete="new-password"
                  className="drw-input"
                  value={password}
                  disabled={clearPassword}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={
                    props.machine.hasPassword
                      ? t('config.passwordSetPlaceholder')
                      : t('config.passwordPlaceholder')
                  }
                />
                <span className="drw-hint">
                  {props.machine.hasPassword
                    ? clearPassword
                      ? t('config.passwordClearPending')
                      : t('config.passwordSavedHint')
                    : t('config.passwordUnsetHint')}
                </span>
                {props.machine.hasPassword && (
                  <label className="drw-check">
                    <input
                      type="checkbox"
                      checked={clearPassword}
                      onChange={(event) => {
                        setClearPassword(event.target.checked)
                        if (event.target.checked) setPassword('')
                      }}
                    />
                    {t('config.passwordClear')}
                  </label>
                )}
              </div>
              <div className="drw-hint" style={{ marginBottom: 12 }}>
                {t('config.connectionHint')}
              </div>
            </>
          )}
          <MachineOptionsFields idPrefix="drw-config" value={options} onChange={setOptions} />
          <RemoteConnectionFields
            idPrefix="drw-config"
            value={remoteConnection}
            onChange={setRemoteConnection}
            supported
            autoLoad
            fetchAddresses={async () => {
              const result = await apiPost<{ addresses: RemoteNetworkAddress[] }>('/machines/remote-addresses', {
                machineId: props.machine.id,
              })
              return result.addresses
            }}
          />
          {error !== undefined && <div className="drw-errorbox">{error}</div>}
          <div className="drw-hint">{t('config.applyHint')}</div>
        </div>
        <div className="drw-modal-foot">
          <button className="drw-btn" onClick={props.onClose} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button className="drw-btn drw-btn-primary" onClick={() => { void save() }} disabled={saving}>
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function WorkspacesView(props: {
  view: MachineStateView
  busyMachineIds: string[]
  interruptibleMachineIds: string[]
  onRefresh: () => void
  onConnect: (machineId: string) => void
  onAbortConnect: (machineId: string) => void
  onDisconnect: (machineId: string) => void
  onStopRuntime: (machineId: string) => void
  onOpen: (machine: MachineInfo) => void
  onAddMachine: (input: {
    name?: string
    host: string
    port: number
    user: string
    identityFile?: string
    password?: string
    installNetwork: InstallNetwork
    npmRegistry?: string
    nodeMirror?: string
    envVars?: Record<string, string>
    credentialMode: CredentialMode
    remoteConnection: RemoteConnectionConfig
    keepRunningRuntime: boolean
  }) => Promise<void>
  onRemoveMachine: (machineId: string) => Promise<void>
  onSetMachineHidden: (machineId: string, hidden: boolean) => Promise<void>
  onReorderMachines: (machineIds: string[]) => Promise<void>
  onSaveMachineConfig: (
    machineId: string,
    patch: {
      installNetwork: InstallNetwork
      npmRegistry?: string
      nodeMirror?: string
      envVars?: Record<string, string>
      credentialMode: CredentialMode
      remoteConnection: RemoteConnectionConfig
      keepRunningRuntime: boolean
      connection?: MachineConnectionPatch
    },
  ) => Promise<void>
  overlayMachineIds: string[]
  externalUrls: Record<string, string>
  onToast: (message: string) => void
}): ReactElement {
  const t = useI18n()
  const { view } = props
  const [addingMachine, setAddingMachine] = useState(view.machines.length === 0)
  const [remoteWs, setRemoteWs] = useState<Record<string, RemoteWsState>>({})
  const [configDialogId, setConfigDialogId] = useState<string | undefined>(undefined)
  const [showHidden, setShowHidden] = useState(false)
  const [draggingMachineId, setDraggingMachineId] = useState<string | undefined>(undefined)
  const [hostDropTarget, setHostDropTarget] = useState<
    { machineId: string; position: HostDropPosition } | undefined
  >(undefined)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const busyMachineIds = new Set(props.busyMachineIds)
  const workspaceRequestsRef = useRef<Record<string, number>>({})
  const loadedWorkspaceMachinesRef = useRef<Set<string>>(new Set())

  // The add-host form lives at the top of the scroll area; bring it into view when opened.
  useEffect(() => {
    if (addingMachine) scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }, [addingMachine])

  const connectedIds = view.machines
    .filter((machine) => machine.status.state === 'connected')
    .map((machine) => machine.id)
  const connectedKey = connectedIds.join('|')

  const loadWorkspaces = useCallback((ids: string[]): void => {
    for (const id of ids) {
      const seq = (workspaceRequestsRef.current[id] ?? 0) + 1
      workspaceRequestsRef.current[id] = seq
      setRemoteWs((prev) => ({
        ...prev,
        [id]: { loading: true, error: undefined, ...(prev[id]?.data === undefined ? {} : { data: prev[id]!.data }) },
      }))
      apiPost<{ workspaces: RemoteWorkspaceInfo[] }>('/workspaces/remote', { machineId: id })
        .then((result) => {
          if (workspaceRequestsRef.current[id] !== seq) return
          setRemoteWs((prev) => ({ ...prev, [id]: { loading: false, data: result.workspaces } }))
        })
        .catch((reason: unknown) => {
          if (workspaceRequestsRef.current[id] !== seq) return
          const message = reason instanceof Error ? reason.message : String(reason)
          setRemoteWs((prev) => ({ ...prev, [id]: { loading: false, error: message } }))
        })
    }
  }, [])

  // Load workspaces only for machines that newly became connected. Adding another
  // host must not reload the workspace lists (or loading state) of hosts already shown.
  useEffect(() => {
    const ids = connectedKey === '' ? [] : connectedKey.split('|')
    const current = new Set(ids)
    for (const id of loadedWorkspaceMachinesRef.current) {
      if (!current.has(id)) workspaceRequestsRef.current[id] = (workspaceRequestsRef.current[id] ?? 0) + 1
    }
    loadedWorkspaceMachinesRef.current = new Set(
      [...loadedWorkspaceMachinesRef.current].filter((id) => current.has(id)),
    )
    setRemoteWs((prev) => {
      const next: Record<string, RemoteWsState> = {}
      for (const id of ids) if (prev[id] !== undefined) next[id] = prev[id]
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
    const missing = workspaceMachineIdsToLoad(ids, loadedWorkspaceMachinesRef.current)
    if (missing.length === 0) return
    for (const id of missing) loadedWorkspaceMachinesRef.current.add(id)
    loadWorkspaces(missing)
  }, [connectedKey, loadWorkspaces])

  useEffect(() => {
    return () => {
      loadedWorkspaceMachinesRef.current.clear()
      for (const id of Object.keys(workspaceRequestsRef.current)) {
        workspaceRequestsRef.current[id] = (workspaceRequestsRef.current[id] ?? 0) + 1
      }
    }
  }, [])

  const reloadWorkspaces = (): void => {
    props.onRefresh()
    loadWorkspaces(connectedIds)
  }

  const renderWorkspaces = (machine: MachineInfo, connected: boolean): ReactElement => {
    if (!connected) return <div className="drw-hint">{t('workspaces.connectHint')}</div>
    const state = remoteWs[machine.id]
    if (state?.error !== undefined) {
      return (
        <div className="drw-errorbox" style={{ marginTop: 0, marginBottom: 0, wordBreak: 'break-word' }}>
          {t('workspaces.loadFailed', { message: state.error })}
          {state.error.includes('404') ? t('workspaces.hostOutdated') : ''}{' '}
          <button className="drw-btn drw-btn-sm" onClick={() => loadWorkspaces([machine.id])}>
            {t('common.retry')}
          </button>
        </div>
      )
    }
    if (state?.data === undefined) return <div className="drw-hint">{t('workspaces.loading')}</div>
    const list = state.data
    if (list.length === 0) {
      return <div className="drw-hint">{t('workspaces.empty')}</div>
    }
    return (
      <>
        {list.map((workspace, index) => (
          <div
            key={workspace.id}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '7px 0',
              ...(index === 0 ? {} : { borderTop: '1px dashed var(--drw-border)' }),
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 560 }}>{workspace.title}</div>
              <div className="drw-hint drw-mono" style={{ wordBreak: 'break-all' }}>
                {t('workspaces.sessionCount', { path: workspace.path, count: workspace.sessionCount })}
              </div>
            </div>
          </div>
        ))}
      </>
    )
  }

  const toggleHidden = (machineId: string, hidden: boolean): void => {
    void props.onSetMachineHidden(machineId, hidden).catch((error: unknown) =>
      props.onToast(error instanceof Error ? error.message : String(error)),
    )
  }

  const persistHostOrder = (machineIds: string[]): void => {
    const current = view.machines.map((machine) => machine.id)
    if (machineIds.length === current.length && machineIds.every((id, index) => id === current[index])) return
    void props.onReorderMachines(machineIds).catch((error: unknown) =>
      props.onToast(error instanceof Error ? error.message : String(error)),
    )
  }

  const clearHostDrag = (): void => {
    setDraggingMachineId(undefined)
    setHostDropTarget(undefined)
  }

  const handleHostDragStart = (event: DragEvent<HTMLElement>, machineId: string): void => {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-drw-host', machineId)
    event.dataTransfer.setData('text/plain', machineId)
    const card = event.currentTarget.closest('.drw-card')
    if (card !== null) event.dataTransfer.setDragImage(card, 24, 24)
    setDraggingMachineId(machineId)
    setHostDropTarget(undefined)
  }

  const handleHostDragOver = (event: DragEvent<HTMLDivElement>, machineId: string): void => {
    if (draggingMachineId === undefined) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (machineId === draggingMachineId) {
      setHostDropTarget(undefined)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const position: HostDropPosition = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    setHostDropTarget((current) =>
      current?.machineId === machineId && current.position === position ? current : { machineId, position },
    )
  }

  const handleHostDrop = (event: DragEvent<HTMLDivElement>, machineId: string): void => {
    const sourceId = draggingMachineId ?? event.dataTransfer.getData('application/x-drw-host')
    if (sourceId === '') return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const position: HostDropPosition = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    clearHostDrag()
    if (sourceId === machineId) return
    persistHostOrder(moveHostId(view.machines.map((machine) => machine.id), sourceId, machineId, position))
  }

  const handleHostKeyDown = (event: KeyboardEvent<HTMLElement>, machineId: string, isHidden: boolean): void => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const group = view.machines
      .filter((machine) => (machine.hidden === true) === isHidden)
      .map((machine) => machine.id)
    const index = group.indexOf(machineId)
    const nearby = index + (event.key === 'ArrowDown' ? 1 : -1)
    if (index === -1 || nearby < 0 || nearby >= group.length) return
    const targetId = group[nearby]!
    persistHostOrder(
      moveHostId(
        view.machines.map((machine) => machine.id),
        machineId,
        targetId,
        event.key === 'ArrowDown' ? 'after' : 'before',
      ),
    )
  }

  const renderMachineCard = (machine: MachineInfo & { status: MachineStatus }, isHidden: boolean): ReactElement => {
    const status = machine.status
    const busy = busyMachineIds.has(machine.id)
    const connected = status.state === 'connected'
    const overlayOpen = props.overlayMachineIds.includes(machine.id)
    const externalUrl = props.externalUrls[machine.id]
    const metaParts =
      machine.source === 'wsl'
        ? [t('machine.wslMeta', { distro: machine.distro ?? machine.name })]
        : [`${machine.user}@${machine.host}:${machine.port}`]
    if (status.localPort !== undefined && status.remotePort !== undefined) {
      metaParts.push(t('machine.localToRemote', { local: status.localPort, remote: status.remotePort }))
    }
    if (status.runtimeVersion !== undefined) metaParts.push(`DSH ${status.runtimeVersion}`)
    if (machine.source === 'ssh-config' && machine.identityFile !== undefined) {
      metaParts.push(t('machine.identityFile', { file: machine.identityFile }))
    }
    metaParts.push(
      t('machine.npmNetwork', {
        mode: machine.installNetwork === 'tunnel' ? t('network.tunnelShort') : t('network.directShort'),
      }),
    )
    metaParts.push(t('machine.credentialMode', { mode: t(CREDENTIAL_SHORT_KEY[machine.credentialMode]) }))
    const remoteConnectionUrl = remoteConnectionOrigin(machine.remoteConnection)
    if (remoteConnectionUrl !== undefined) {
      metaParts.push(t('machine.remoteConnection', { url: remoteConnectionUrl }))
    }
    if (machine.npmRegistry !== undefined) metaParts.push(t('machine.npmRegistry', { registry: machine.npmRegistry }))
    if (machine.nodeMirror !== undefined) metaParts.push(t('machine.nodeMirror', { mirror: machine.nodeMirror }))
    if (machine.envVars !== undefined) {
      metaParts.push(t('machine.envVars', { names: Object.keys(machine.envVars).join(', ') }))
    }
    if (machine.keepRunningRuntime === true) metaParts.push(t('machine.keepRunningRuntime'))
    const dropPosition = hostDropTarget?.machineId === machine.id ? hostDropTarget.position : undefined
    const cardClassName = [
      'drw-card',
      draggingMachineId === machine.id ? 'drw-card-dragging' : '',
      dropPosition === undefined ? '' : `drw-card-drop-${dropPosition}`,
    ]
      .filter((part) => part !== '')
      .join(' ')
    return (
      <div
        className={cardClassName}
        key={machine.id}
        onDragOver={(event) => handleHostDragOver(event, machine.id)}
        onDrop={(event) => handleHostDrop(event, machine.id)}
      >
        <div className="drw-card-head">
          <div style={{ minWidth: 0 }}>
            <div className="drw-card-title">
              <span
                className="drw-drag-handle"
                draggable
                role="button"
                tabIndex={0}
                aria-label={t('machine.dragHandle')}
                aria-keyshortcuts="ArrowUp ArrowDown"
                title={t('machine.dragHandle')}
                onDragStart={(event) => handleHostDragStart(event, machine.id)}
                onDragEnd={clearHostDrag}
                onKeyDown={(event) => handleHostKeyDown(event, machine.id, isHidden)}
              >
                <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true" focusable="false">
                  <circle cx="3" cy="3" r="1.4" fill="currentColor" />
                  <circle cx="9" cy="3" r="1.4" fill="currentColor" />
                  <circle cx="3" cy="8" r="1.4" fill="currentColor" />
                  <circle cx="9" cy="8" r="1.4" fill="currentColor" />
                  <circle cx="3" cy="13" r="1.4" fill="currentColor" />
                  <circle cx="9" cy="13" r="1.4" fill="currentColor" />
                </svg>
              </span>
              <span className="drw-dot" data-state={status.state} />
              <span>{machine.name}</span>
              <span className="drw-badge" data-tone={stateTone(status.state)}>
                {t(STATE_KEY[status.state])}
              </span>
              <span className="drw-badge">
                {machine.source === 'ssh-config'
                  ? t('machine.sshConfigBadge')
                  : machine.source === 'wsl'
                    ? t('machine.wslBadge')
                    : t('machine.manual')}
              </span>
              {isHidden && <span className="drw-badge">{t('machine.hiddenBadge')}</span>}
              {overlayOpen && <span className="drw-badge" data-tone="accent">{t('machine.tabOpen')}</span>}
            </div>
            <div className="drw-card-meta">{metaParts.join(' · ')}</div>
            {status.state === 'failed' && status.message !== undefined && (
              <div className="drw-errorbox" style={{ marginTop: 8, marginBottom: 0, wordBreak: 'break-word' }}>
                {status.message}
              </div>
            )}
          </div>
          <div className="drw-card-actions">
            {connected ? (
              <>
                <button className="drw-btn drw-btn-primary" onClick={() => props.onOpen(machine)} disabled={busy}>
                  {t('machine.openRemote')}
                </button>
                <button className="drw-btn" onClick={() => props.onDisconnect(machine.id)} disabled={busy}>
                  {t('common.disconnect')}
                </button>
                <button className="drw-btn drw-btn-danger" onClick={() => props.onStopRuntime(machine.id)} disabled={busy}>
                  {t('common.stopRuntime')}
                </button>
              </>
            ) : (
              <>
                <button className="drw-btn drw-btn-primary" onClick={() => props.onConnect(machine.id)} disabled={busy}>
                  {busy ? `${t(STATE_KEY[status.state])}…` : status.state === 'failed' ? t('machine.retryConnect') : t('common.connect')}
                </button>
                {props.interruptibleMachineIds.includes(machine.id) && (
                  <button className="drw-btn drw-btn-danger" onClick={() => props.onAbortConnect(machine.id)}>
                    {t('common.abort')}
                  </button>
                )}
              </>
            )}
            <button className="drw-btn drw-btn-sm" onClick={() => setConfigDialogId(machine.id)} disabled={busy}>
              {t('machine.configButton')}
            </button>
            <button className="drw-btn drw-btn-sm" onClick={() => toggleHidden(machine.id, !isHidden)} disabled={busy}>
              {isHidden ? t('machine.show') : t('machine.hide')}
            </button>
            {machine.source === 'manual' && !connected && (
              <button
                className="drw-btn drw-btn-danger drw-btn-sm"
                onClick={() => {
                  void props.onRemoveMachine(machine.id).catch((error: unknown) =>
                    props.onToast(error instanceof Error ? error.message : String(error)),
                  )
                }}
                disabled={busy}
              >
                {t('common.remove')}
              </button>
            )}
          </div>
        </div>

        <div style={{ marginTop: 12 }}>
          {renderWorkspaces(machine, connected)}
          {externalUrl !== undefined && (
            <div style={{ marginTop: 8 }}>
              <a href={externalUrl} target="_blank" rel="noreferrer" className="drw-hint" style={{ color: 'var(--drw-accent)' }}>
                {t('machine.externalOpenHint')}
              </a>
            </div>
          )}
        </div>
      </div>
    )
  }

  const visibleMachines = view.machines.filter((machine) => machine.hidden !== true)
  const hiddenMachines = view.machines.filter((machine) => machine.hidden === true)

  const configMachine = configDialogId === undefined ? undefined : view.machines.find((item) => item.id === configDialogId)
  return (
    <>
    <div className="drw-page">
      <div className="drw-page-ops">
        <div className="drw-toolbar">
          <button className="drw-btn" onClick={() => setAddingMachine((value) => !value)}>
            {t('addMachine.open')}
          </button>
          <button className="drw-btn" onClick={reloadWorkspaces}>
            {t('common.refresh')}
          </button>
          <span className="drw-hint" style={{ marginLeft: 'auto' }}>
            {t('workspaces.toolbarHint', { version: view.dshVersion })}
          </span>
        </div>
      </div>

      <div className="drw-page-scroll" ref={scrollRef}>
        {addingMachine && (
          <AddMachineForm
            onSubmit={props.onAddMachine}
            onCancel={view.machines.length === 0 ? undefined : () => setAddingMachine(false)}
            onToast={props.onToast}
          />
        )}
        {view.machines.length === 0 && !addingMachine && (
          <div className="drw-empty">{t('workspaces.noMachines')}</div>
        )}
        {visibleMachines.length === 0 && hiddenMachines.length > 0 && !showHidden && (
          <div className="drw-hint" style={{ marginBottom: 10 }}>
            {t('workspaces.allHidden', { count: hiddenMachines.length })}
          </div>
        )}

        {visibleMachines.map((machine) => renderMachineCard(machine, false))}

        {hiddenMachines.length > 0 && (
          <div>
            <button
              className="drw-btn drw-btn-sm"
              aria-expanded={showHidden}
              onClick={() => setShowHidden((value) => !value)}
            >
              {showHidden
                ? t('workspaces.hiddenCollapse', { count: hiddenMachines.length })
                : t('workspaces.hiddenExpand', { count: hiddenMachines.length })}
            </button>
            {showHidden && (
              <div style={{ marginTop: 10 }}>
                {hiddenMachines.map((machine) => renderMachineCard(machine, true))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
    {configMachine !== undefined && (
      <ConfigDialog
        key={configMachine.id}
        machine={configMachine}
        onClose={() => setConfigDialogId(undefined)}
        onSave={props.onSaveMachineConfig}
      />
    )}
    </>
  )
}
