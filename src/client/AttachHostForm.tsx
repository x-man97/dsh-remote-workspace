import { useEffect, useRef, useState, type ReactElement } from 'react'

import type {
  AttachCarrierConfig,
  DockerContainerCandidate,
  DockerDiscoveryReason,
  DockerDiscoveryResult,
  DockerRuntimeDetectionResult,
  MachineInfo,
} from '../shared/types'
import { apiGet, apiPost } from './api'
import { useI18n, type I18nKey } from './i18n'

type AttachMode = 'ssh-tcp' | 'local-tcp' | 'docker-exec-ssh' | 'docker-exec-local'

const MODE_KEY: Record<AttachMode, I18nKey> = {
  'ssh-tcp': 'attach.mode.sshTcp',
  'local-tcp': 'attach.mode.localTcp',
  'docker-exec-ssh': 'attach.mode.dockerExecSsh',
  'docker-exec-local': 'attach.mode.dockerExecLocal',
}

const REASON_KEY: Record<DockerDiscoveryReason, I18nKey> = {
  DOCKER_CLI_UNAVAILABLE: 'attach.reason.cliUnavailable',
  DOCKER_DAEMON_UNAVAILABLE: 'attach.reason.daemonUnavailable',
  DOCKER_PERMISSION_DENIED: 'attach.reason.permissionDenied',
  DOCKER_TIMEOUT: 'attach.reason.timeout',
  DOCKER_SCAN_FAILED: 'attach.reason.scanFailed',
  SSH_UNREACHABLE: 'attach.reason.sshUnreachable',
  SSH_AUTH_FAILED: 'attach.reason.sshAuthFailed',
}

const MODE_HINT_KEY: Record<AttachMode, I18nKey> = {
  'ssh-tcp': 'attach.modeHint.sshTcp',
  'local-tcp': 'attach.modeHint.localTcp',
  'docker-exec-ssh': 'attach.modeHint.dockerExecSsh',
  'docker-exec-local': 'attach.modeHint.dockerExecLocal',
}

function modeOf(machine: MachineInfo | undefined): AttachMode {
  const carrier = machine?.attach?.carrier
  if (carrier === undefined) return 'local-tcp'
  if (carrier.kind === 'ssh-tcp') return 'ssh-tcp'
  if (carrier.kind === 'local-tcp') return 'local-tcp'
  return carrier.via === 'local' ? 'docker-exec-local' : 'docker-exec-ssh'
}

function carrierOf(machine: MachineInfo | undefined): AttachCarrierConfig | undefined {
  return machine?.attach?.carrier
}

function needsSsh(mode: AttachMode): boolean {
  return mode === 'ssh-tcp' || mode === 'docker-exec-ssh'
}

function isDockerExec(mode: AttachMode): boolean {
  return mode === 'docker-exec-local' || mode === 'docker-exec-ssh'
}

function parseTokenInput(raw: string): { token?: string; port?: string; hostname?: string } {
  const value = raw.trim()
  if (value === '') return {}
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      const token = url.searchParams.get('token')
      if (token !== null && token !== '') {
        return {
          token,
          ...(url.port === '' ? {} : { port: url.port }),
          ...(url.hostname === '' ? {} : { hostname: url.hostname }),
        }
      }
    } catch {
      // treat as a raw token
    }
  }
  return { token: value }
}

function CandidateHint(props: { candidate: DockerContainerCandidate | undefined; count: number; t: ReturnType<typeof useI18n> }): ReactElement | null {
  const { candidate, count, t } = props
  if (candidate === undefined) {
    return count > 0 ? <span className="drw-hint">{t('attach.scan.count', { count })}</span> : null
  }
  return (
    <span className="drw-hint">
      {t('attach.scan.selected', {
        id: candidate.shortId,
        image: candidate.image || '—',
        state: candidate.status || candidate.state || '—',
      })}
      {candidate.ports ? ` · ${t('attach.scan.ports', { ports: candidate.ports })}` : ''}
    </span>
  )
}

export function AttachHostForm(props: {
  mode: 'add' | 'edit'
  machine?: MachineInfo
  onSaved: () => void | Promise<void>
  onCancel?: () => void
  onToast: (message: string) => void
}): ReactElement {
  const t = useI18n()
  const initial = props.mode === 'edit' ? props.machine : undefined
  const carrier = carrierOf(initial)
  const initialMode = modeOf(initial)
  const [name, setName] = useState(initial?.name ?? '')
  const [attachMode, setAttachMode] = useState<AttachMode>(initialMode)
  const [sshHost, setSshHost] = useState(initial?.host ?? '')
  const [sshPort, setSshPort] = useState(String(initial?.port && initial.port > 0 ? initial.port : 22))
  const [sshUser, setSshUser] = useState(initial?.user ?? '')
  const [identityFile, setIdentityFile] = useState(initial?.identityFile ?? '')
  const [sshPassword, setSshPassword] = useState('')
  const [clearPassword, setClearPassword] = useState(false)
  const [targetHost, setTargetHost] = useState(
    carrier?.kind === 'ssh-tcp'
      ? carrier.targetHost
      : carrier?.kind === 'docker-exec'
        ? (carrier.targetHost ?? '127.0.0.1')
        : '127.0.0.1',
  )
  const [targetPort, setTargetPort] = useState(
    carrier === undefined ? '' : String(carrier.targetPort),
  )
  const [container, setContainer] = useState(carrier?.kind === 'docker-exec' ? carrier.container : '')
  const [nodePath, setNodePath] = useState(carrier?.kind === 'docker-exec' ? (carrier.nodePath ?? '') : '')
  const [dshHome, setDshHome] = useState(initial?.attach?.dshHome ?? '')
  const [tokenInput, setTokenInput] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [scanning, setScanning] = useState(false)
  const [scanResult, setScanResult] = useState<DockerDiscoveryResult | undefined>()
  const [scanRequestError, setScanRequestError] = useState<string | undefined>()
  const [detecting, setDetecting] = useState(false)
  const [detectMessage, setDetectMessage] = useState<string | undefined>()
  const remoteAutoScanned = useRef(false)
  const scanSeq = useRef(0)
  const detectSeq = useRef(0)
  const listId = `drw-attach-containers-${initial?.id ?? 'new'}`

  const scan = async (): Promise<void> => {
    const seq = scanSeq.current + 1
    scanSeq.current = seq
    setScanning(true)
    setScanRequestError(undefined)
    try {
      let result: DockerDiscoveryResult
      if (attachMode === 'docker-exec-local') {
        result = await apiGet<DockerDiscoveryResult>('/local-docker/containers')
      } else if (attachMode === 'docker-exec-ssh') {
        const savedSshMatches =
          initial !== undefined &&
          initial.ownership === 'attached' &&
          (initial.attach?.carrier.kind === 'docker-exec' && initial.attach.carrier.via === 'ssh') &&
          sshHost.trim() === initial.host &&
          String(initial.port) === sshPort.trim() &&
          sshUser.trim() === initial.user &&
          identityFile.trim() === (initial.identityFile ?? '')
        result = await apiPost<DockerDiscoveryResult>('/remote-docker/containers', {
          ssh: {
            host: sshHost.trim(),
            port: Number(sshPort) || 22,
            user: sshUser.trim(),
            ...(identityFile.trim() === '' ? {} : { identityFile: identityFile.trim() }),
          },
          ...(sshPassword !== '' && !clearPassword ? { password: sshPassword } : {}),
          ...(savedSshMatches && (sshPassword === '' || clearPassword) && initial !== undefined
            ? { attachHostId: initial.id }
            : {}),
        })
      } else {
        return
      }
      if (scanSeq.current !== seq) return
      setScanResult(result)
    } catch (reason) {
      if (scanSeq.current !== seq) return
      setScanResult(undefined)
      setScanRequestError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (scanSeq.current === seq) setScanning(false)
    }
  }

  useEffect(() => {
    if (attachMode === 'docker-exec-local') {
      setScanResult(undefined)
      setScanRequestError(undefined)
      void scan()
    } else if (attachMode === 'docker-exec-ssh' && initial !== undefined && !remoteAutoScanned.current) {
      remoteAutoScanned.current = true
      void scan()
    } else if (!isDockerExec(attachMode)) {
      setScanResult(undefined)
      setScanRequestError(undefined)
    }
    // Deliberately only when the carrier mode changes; SSH input edits require an explicit scan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachMode])

  const candidates = scanResult?.available === true ? scanResult.containers : []
  const selectedCandidate = candidates.find((item) => item.name === container.trim() || item.id === container.trim())

  const detectRuntime = async (containerValue?: string): Promise<void> => {
    const targetContainer = (containerValue ?? container).trim()
    if (!isDockerExec(attachMode)) return
    if (targetContainer === '') {
      setDetectMessage(t('attach.detect.needContainer'))
      return
    }
    if (attachMode === 'docker-exec-ssh' && (sshHost.trim() === '' || sshUser.trim() === '')) {
      setDetectMessage(t('attach.detect.needSsh'))
      return
    }
    const seq = detectSeq.current + 1
    detectSeq.current = seq
    setDetecting(true)
    setDetectMessage(undefined)
    try {
      const payload: Record<string, unknown> = {
        via: attachMode === 'docker-exec-local' ? 'local' : 'ssh',
        container: targetContainer,
      }
      if (attachMode === 'docker-exec-ssh') {
        const savedSshMatches =
          initial !== undefined &&
          initial.ownership === 'attached' &&
          initial.attach?.carrier.kind === 'docker-exec' &&
          initial.attach.carrier.via === 'ssh' &&
          sshHost.trim() === initial.host &&
          String(initial.port) === sshPort.trim() &&
          sshUser.trim() === initial.user &&
          identityFile.trim() === (initial.identityFile ?? '')
        payload.ssh = {
          host: sshHost.trim(),
          port: Number(sshPort) || 22,
          user: sshUser.trim(),
          ...(identityFile.trim() === '' ? {} : { identityFile: identityFile.trim() }),
        }
        if (sshPassword !== '' && !clearPassword) payload.password = sshPassword
        if (savedSshMatches && (sshPassword === '' || clearPassword) && initial !== undefined) {
          payload.attachHostId = initial.id
        }
      }
      const result = await apiPost<DockerRuntimeDetectionResult>('/docker-runtime/detect', payload)
      if (detectSeq.current !== seq) return
      if (result.token !== undefined) {
        setTokenInput(result.token)
        setClearToken(false)
      }
      if (result.dshHome !== undefined) setDshHome(result.dshHome)
      if (result.targetPort !== undefined) setTargetPort(String(result.targetPort))
      if (result.targetHost !== undefined) setTargetHost(result.targetHost)
      const foundFields: string[] = []
      if (result.token !== undefined) foundFields.push(t('attach.detect.token'))
      if (result.dshHome !== undefined) foundFields.push('DSH_HOME')
      const missingFields = result.missing.map((field) =>
        field === 'token' ? t('attach.detect.token') : 'DSH_HOME',
      )
      if (foundFields.length > 0 && missingFields.length === 0) {
        setDetectMessage(t('attach.detect.success', { fields: foundFields.join(', ') }))
      } else if (foundFields.length > 0) {
        setDetectMessage(
          t('attach.detect.partial', { fields: foundFields.join(', '), missing: missingFields.join(', ') }),
        )
      } else {
        setDetectMessage(
          t('attach.detect.none', {
            missing: missingFields.join(', '),
            reason: result.message ?? '',
          }),
        )
      }
    } catch (reason) {
      if (detectSeq.current !== seq) return
      setDetectMessage(
        t('attach.detect.failed', { message: reason instanceof Error ? reason.message : String(reason) }),
      )
    } finally {
      if (detectSeq.current === seq) setDetecting(false)
    }
  }

  const submit = async (): Promise<void> => {
    setError(undefined)
    setSaving(true)
    try {
      const parsedToken = parseTokenInput(tokenInput)
      if (parsedToken.port !== undefined && targetPort.trim() === '') setTargetPort(parsedToken.port)
      const effectivePort = targetPort.trim() === '' && parsedToken.port !== undefined ? parsedToken.port : targetPort
      const currentTargetHost = targetHost.trim()
      const loopbackTarget =
        currentTargetHost === '' ||
        currentTargetHost === '127.0.0.1' ||
        currentTargetHost === 'localhost' ||
        currentTargetHost === '::1' ||
        currentTargetHost === '[::1]'
      const urlHost = parsedToken.hostname
      const urlHostIsLoopback =
        urlHost === undefined || urlHost === '127.0.0.1' || urlHost === 'localhost' || urlHost === '::1' || urlHost === '[::1]'
      const effectiveTargetHost =
        attachMode !== 'local-tcp' && loopbackTarget && urlHost !== undefined && !urlHostIsLoopback
          ? urlHost
          : currentTargetHost
      if (effectiveTargetHost !== currentTargetHost) setTargetHost(effectiveTargetHost)
      let nextCarrier: AttachCarrierConfig
      const numericTargetPort = Number(effectivePort)
      if (attachMode === 'ssh-tcp') {
        nextCarrier = {
          kind: 'ssh-tcp',
          targetHost: effectiveTargetHost === '' ? '127.0.0.1' : effectiveTargetHost,
          targetPort: numericTargetPort,
        }
      } else if (attachMode === 'local-tcp') {
        nextCarrier = { kind: 'local-tcp', targetPort: numericTargetPort }
      } else {
        const node = nodePath.trim()
        nextCarrier = {
          kind: 'docker-exec',
          via: attachMode === 'docker-exec-local' ? 'local' : 'ssh',
          container: container.trim(),
          ...(effectiveTargetHost === '' ? {} : { targetHost: effectiveTargetHost }),
          targetPort: numericTargetPort,
          ...(node === '' ? {} : { nodePath: node }),
        }
      }
      const payload: Record<string, unknown> = {
        name: name.trim(),
        carrier: nextCarrier,
        dshHome: dshHome.trim(),
      }
      if (needsSsh(attachMode)) {
        payload.ssh = {
          host: sshHost.trim(),
          port: Number(sshPort) || 22,
          user: sshUser.trim(),
          ...(identityFile.trim() === '' ? {} : { identityFile: identityFile.trim() }),
        }
        if (sshPassword !== '') payload.password = sshPassword
        if (clearPassword) payload.clearPassword = true
      }
      if (parsedToken.token !== undefined) payload.token = parsedToken.token
      if (clearToken && parsedToken.token === undefined) payload.clearToken = true
      if (props.mode === 'edit' && initial !== undefined) payload.id = initial.id
      await apiPost(props.mode === 'edit' ? '/attach-hosts/update' : '/attach-hosts', payload)
      props.onToast(t(props.mode === 'edit' ? 'attach.form.saved' : 'attach.form.added'))
      setTokenInput('')
      if (props.mode === 'add') {
        setName('')
        setTargetPort('')
        setContainer('')
        setNodePath('')
        setDshHome('')
        setTokenInput('')
      }
      await props.onSaved()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  const sshFields = (
    <div className="drw-grid">
      <div className="drw-field">
        <label htmlFor="drw-attach-ssh-host">{t('addMachine.host')}</label>
        <input id="drw-attach-ssh-host" className="drw-input" value={sshHost} onChange={(e) => setSshHost(e.target.value)} placeholder={t('addMachine.hostPlaceholder')} />
      </div>
      <div className="drw-field">
        <label htmlFor="drw-attach-ssh-user">{t('addMachine.user')}</label>
        <input id="drw-attach-ssh-user" className="drw-input" value={sshUser} onChange={(e) => setSshUser(e.target.value)} placeholder="dev" />
      </div>
      <div className="drw-field">
        <label htmlFor="drw-attach-ssh-port">{t('addMachine.port')}</label>
        <input id="drw-attach-ssh-port" className="drw-input" value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="22" />
      </div>
      <div className="drw-field" style={{ gridColumn: '1 / -1' }}>
        <label htmlFor="drw-attach-identity">{t('addMachine.identityFile')}</label>
        <input id="drw-attach-identity" className="drw-input drw-mono" value={identityFile} onChange={(e) => setIdentityFile(e.target.value)} placeholder={t('addMachine.identityFilePlaceholder')} />
      </div>
      <div className="drw-field" style={{ gridColumn: '1 / -1' }}>
        <label htmlFor="drw-attach-password">{t('config.password')}</label>
        <input
          id="drw-attach-password"
          type="password"
          autoComplete="new-password"
          className="drw-input"
          value={sshPassword}
          disabled={clearPassword}
          onChange={(e) => setSshPassword(e.target.value)}
          placeholder={initial?.hasPassword === true ? t('config.passwordSetPlaceholder') : t('config.passwordPlaceholder')}
        />
        {initial?.hasPassword === true && (
          <label className="drw-check">
            <input
              type="checkbox"
              checked={clearPassword}
              onChange={(e) => {
                setClearPassword(e.target.checked)
                if (e.target.checked) setSshPassword('')
              }}
            />
            {t('config.passwordClear')}
          </label>
        )}
      </div>
    </div>
  )

  return (
    <div className="drw-panel">
      {props.mode === 'add' && <div className="drw-panel-title">{t('attach.form.addTitle')}</div>}
      <div className="drw-grid">
        <div className="drw-field">
          <label htmlFor="drw-attach-name">{t('addMachine.name')}</label>
          <input id="drw-attach-name" className="drw-input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('attach.form.namePlaceholder')} />
        </div>
        <div className="drw-field">
          <label htmlFor="drw-attach-mode">{t('attach.form.mode')}</label>
          <select
            id="drw-attach-mode"
            className="drw-select"
            value={attachMode}
            onChange={(e) => {
              const next = e.target.value as AttachMode
              setAttachMode(next)
              setScanResult(undefined)
              setScanRequestError(undefined)
              setDetectMessage(undefined)
            }}
          >
            {(Object.keys(MODE_KEY) as AttachMode[]).map((mode) => (
              <option key={mode} value={mode}>{t(MODE_KEY[mode])}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="drw-hint" style={{ marginBottom: 8 }}>
        {t(MODE_HINT_KEY[attachMode])}
      </div>
      {needsSsh(attachMode) && sshFields}
      <div className="drw-grid">
        {attachMode !== 'local-tcp' && (
          <div className="drw-field">
            <label htmlFor="drw-attach-target-host">
              {attachMode === 'ssh-tcp' ? t('attach.form.targetHost') : t('attach.form.containerTargetHost')}
            </label>
            <input id="drw-attach-target-host" className="drw-input" value={targetHost} onChange={(e) => setTargetHost(e.target.value)} placeholder="127.0.0.1" />
          </div>
        )}
        <div className="drw-field">
          <label htmlFor="drw-attach-target-port">{attachMode === 'local-tcp' || attachMode === 'ssh-tcp' ? t('attach.form.targetPort') : t('attach.form.containerPort')}</label>
          <input id="drw-attach-target-port" className="drw-input" value={targetPort} onChange={(e) => setTargetPort(e.target.value)} placeholder="3080" />
        </div>
        {isDockerExec(attachMode) && (
          <div className="drw-field">
            <label htmlFor="drw-attach-node">{t('attach.form.nodePath')}</label>
            <input id="drw-attach-node" className="drw-input drw-mono" value={nodePath} onChange={(e) => setNodePath(e.target.value)} placeholder="node" />
          </div>
        )}
      </div>
      {isDockerExec(attachMode) && (
        <div className="drw-field">
          <label htmlFor="drw-attach-container">{t('attach.form.container')}</label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              id="drw-attach-container"
              className="drw-input drw-mono"
              list={listId}
              value={container}
              onChange={(e) => {
                const next = e.target.value
                setContainer(next)
                setDetectMessage(undefined)
                if (isDockerExec(attachMode) && next !== container && candidates.some((item) => item.name === next || item.id === next)) {
                  void detectRuntime(next)
                }
              }}
              placeholder={attachMode === 'docker-exec-local' ? t('attach.form.containerPlaceholder') : t('attach.form.containerRemotePlaceholder')}
            />
            <button className="drw-btn" type="button" onClick={() => { void scan() }} disabled={scanning || (attachMode === 'docker-exec-ssh' && (sshHost.trim() === '' || sshUser.trim() === ''))}>
              {scanning
                ? t('attach.scan.scanning')
                : attachMode === 'docker-exec-local'
                  ? t('attach.scan.local')
                  : t('attach.scan.remote')}
            </button>
          </div>
          <datalist id={listId}>
            {candidates.map((candidate) => (
              <option key={candidate.id} value={candidate.name}>
                {candidate.shortId} · {candidate.image} · {candidate.status || candidate.state}{candidate.ports ? ` · ${candidate.ports}` : ''}
              </option>
            ))}
          </datalist>
          {scanRequestError !== undefined && (
            <div className="drw-warnbox" style={{ marginTop: 6, marginBottom: 0 }}>{t('attach.scan.failed', { message: scanRequestError })}</div>
          )}
          {scanRequestError === undefined && scanning && (
            <span className="drw-hint">{attachMode === 'docker-exec-local' ? t('attach.scan.scanningLocal') : t('attach.scan.scanningRemote')}</span>
          )}
          {scanRequestError === undefined && !scanning && scanResult !== undefined && (
            scanResult.available ? (
              <CandidateHint candidate={selectedCandidate} count={candidates.length} t={t} />
            ) : (
              <div className="drw-warnbox" style={{ marginTop: 6, marginBottom: 0 }}>
                {t('attach.scan.unavailable', {
                  reason: t(REASON_KEY[scanResult.reason ?? 'DOCKER_SCAN_FAILED']),
                  message: scanResult.message ?? '',
                })}
                {' '}{t('attach.scan.manualFallback')}
              </div>
            )
          )}
          <span className="drw-hint">{t('attach.form.containerHint')}</span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 }}>
            <button
              className="drw-btn"
              type="button"
              onClick={() => { void detectRuntime() }}
              disabled={
                detecting ||
                container.trim() === '' ||
                (attachMode === 'docker-exec-ssh' && (sshHost.trim() === '' || sshUser.trim() === ''))
              }
            >
              {detecting ? t('attach.detect.busy') : t('attach.detect.button')}
            </button>
            {detectMessage !== undefined && <span className="drw-hint">{detectMessage}</span>}
          </div>
          <span className="drw-hint">{t('attach.detect.hint')}</span>
        </div>
      )}
      <div className="drw-field">
        <label htmlFor="drw-attach-token">{t('attach.form.token')}</label>
        <input
          id="drw-attach-token"
          type="password"
          autoComplete="off"
          className="drw-input drw-mono"
          value={tokenInput}
          disabled={clearToken}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder={initial?.hasToken === true ? t('attach.form.tokenSetPlaceholder') : t('attach.form.tokenPlaceholder')}
        />
        <span className="drw-hint">
          {initial?.hasToken === true
            ? (clearToken ? t('attach.form.tokenClearPending') : t('attach.form.tokenSavedHint'))
            : t('attach.form.tokenHint')}
        </span>
        {initial?.hasToken === true && (
          <label className="drw-check">
            <input
              type="checkbox"
              checked={clearToken}
              onChange={(e) => {
                setClearToken(e.target.checked)
                if (e.target.checked) setTokenInput('')
              }}
            />
            {t('attach.form.tokenClear')}
          </label>
        )}
      </div>
      <div className="drw-field">
        <label htmlFor="drw-attach-dsh-home">{t('attach.form.dshHome')}</label>
        <input id="drw-attach-dsh-home" className="drw-input drw-mono" value={dshHome} onChange={(e) => setDshHome(e.target.value)} placeholder={t('attach.form.dshHomePlaceholder')} />
        <span className="drw-hint">{t('attach.form.dshHomeHint')}</span>
      </div>
      {error !== undefined && <div className="drw-errorbox" style={{ marginTop: 6 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button
          className="drw-btn drw-btn-primary"
          type="button"
          onClick={() => { void submit() }}
          disabled={saving || (needsSsh(attachMode) && (sshHost.trim() === '' || sshUser.trim() === ''))}
        >
          {saving ? t('common.saving') : props.mode === 'edit' ? t('common.save') : t('attach.form.submit')}
        </button>
        {props.onCancel !== undefined && (
          <button className="drw-btn" type="button" onClick={props.onCancel} disabled={saving}>
            {t('common.cancel')}
          </button>
        )}
      </div>
      <div className="drw-hint" style={{ marginTop: 8 }}>{t('attach.form.footerHint')}</div>
    </div>
  )
}
