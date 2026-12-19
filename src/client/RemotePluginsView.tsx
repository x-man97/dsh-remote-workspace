import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'

import type { ApplyRequest, MachineInfo, MachineStatus, PluginRow, RemotePluginsView as RemotePluginsViewData, Settings } from '../shared/types'
import { apiPost } from './api'
import { useI18n, type I18nKey } from './i18n'
import { PlanDialog, type PlanDialogItem } from './PlanDialog'

const STATUS_TONE: Record<PluginRow['status'], string> = {
  'not-installed': '',
  installed: 'ok',
  'version-mismatch': 'warn',
  disabled: 'warn',
  error: 'danger',
  'remote-only': 'accent',
  core: '',
  self: '',
}

const STATUS_KEY: Record<PluginRow['status'], I18nKey> = {
  'not-installed': 'pluginStatus.not-installed',
  installed: 'pluginStatus.installed',
  'version-mismatch': 'pluginStatus.version-mismatch',
  disabled: 'pluginStatus.disabled',
  error: 'pluginStatus.error',
  'remote-only': 'pluginStatus.remote-only',
  core: 'pluginStatus.core',
  self: 'pluginStatus.self',
}

function SelectAllCheckbox(props: {
  checked: boolean
  indeterminate: boolean
  onChange: () => void
  disabled?: boolean
  title?: string
}): ReactElement {
  const ref = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = props.indeterminate
  }, [props.indeterminate])
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={props.checked}
      disabled={props.disabled === true}
      onChange={props.onChange}
      title={props.title}
    />
  )
}

function pluginTitle(row: PluginRow): string {
  if (row.title !== '' && row.title !== row.name) return row.title
  return row.name
}

export function RemotePluginsView(props: {
  view: { machines: (MachineInfo & { status: MachineStatus })[]; settings: Settings }
  busyMachineId?: string
  onRefresh: () => void
  onConnect: (machineId: string) => void
  onApply: (machineId: string, body: ApplyRequest) => Promise<void>
  onToast: (message: string) => void
}): ReactElement {
  const t = useI18n()
  const { view } = props
  const machines = useMemo(() => view.machines.filter((item) => item.hidden !== true), [view.machines])
  const settings = props.view.settings
  const [machineId, setMachineId] = useState('')
  const [data, setData] = useState<RemotePluginsViewData | undefined>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [reloadKey, setReloadKey] = useState(0)
  const [dialog, setDialog] = useState<{ items: PlanDialogItem[] } | undefined>()

  useEffect(() => {
    if (machines.length === 0) return
    if (machineId === '' || !machines.some((machine) => machine.id === machineId)) {
      const connected = machines.find((machine) => machine.status.state === 'connected')
      setMachineId((connected ?? machines[0])!.id)
    }
  }, [machines, machineId])

  const machine = machines.find((item) => item.id === machineId)
  const connectivity = machine?.status.state
  const connected = connectivity === 'connected'
  const attached = machine?.source === 'attach'
  const busy = props.busyMachineId !== undefined && props.busyMachineId === machineId

  useEffect(() => {
    if (!connected || machineId === '') {
      setData(undefined)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(undefined)
    apiPost<RemotePluginsViewData>('/plugins', { machineId })
      .then((result) => {
        if (!cancelled) setData(result)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [connected, machineId, reloadKey])

  const missingInstallable = useMemo(
    () => (data?.rows ?? []).filter((row) => row.status === 'not-installed' && row.local !== undefined && !row.local.isSelf && row.local.hasLocalDir),
    [data],
  )
  const updatableRows = useMemo(
    () =>
      (data?.rows ?? []).filter(
        (row) =>
          row.status === 'version-mismatch' &&
          row.local !== undefined &&
          !row.local.isSelf &&
          row.local.hasLocalDir &&
          row.remote !== undefined,
      ),
    [data],
  )

  const refreshPlugins = (): void => {
    props.onRefresh()
    setReloadKey((value) => value + 1)
  }

  const openDialog = (items: PlanDialogItem[]): void => setDialog({ items })

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const isSelectable = (row: PluginRow): boolean => {
    if (row.status === 'self') return false
    const installable =
      row.local !== undefined &&
      !row.local.isSelf &&
      row.local.hasLocalDir &&
      (attached
        ? row.status === 'not-installed'
        : row.status === 'not-installed' || row.status === 'version-mismatch' || row.status === 'disabled' || row.status === 'error')
    return installable || row.remote !== undefined
  }
  const selectableRows = useMemo(() => (data?.rows ?? []).filter(isSelectable), [data])
  const selectableKey = selectableRows.map((row) => row.name).join('|')
  useEffect(() => {
    setSelected(new Set())
  }, [machineId])
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev
      const valid = new Set(selectableKey === '' ? [] : selectableKey.split('|'))
      const next = new Set([...prev].filter((name) => valid.has(name)))
      return next.size === prev.size ? prev : next
    })
  }, [selectableKey])
  const selectedRows = (data?.rows ?? []).filter((row) => selected.has(row.name))
  const installableSelected = selectedRows.filter(
    (row) =>
      row.local !== undefined &&
      !row.local.isSelf &&
      row.local.hasLocalDir &&
      (attached
        ? row.status === 'not-installed' && row.remote === undefined
        : row.status === 'not-installed' || row.status === 'version-mismatch' || row.status === 'disabled' || row.status === 'error'),
  )
  const uninstallSelected = selectedRows.filter((row) => row.remote !== undefined)
  const allSelected = selectableRows.length > 0 && selectableRows.every((row) => selected.has(row.name))
  const someSelected = selectableRows.some((row) => selected.has(row.name))
  const toggleRow = (name: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }
  const toggleAll = (): void => {
    setSelected(allSelected ? new Set() : new Set(selectableRows.map((row) => row.name)))
  }
  const batchInstall = (): void => {
    openDialog(
      installableSelected.map((row) => ({
        name: row.name,
        action: row.remote !== undefined ? ('update' as const) : ('install' as const),
      })),
    )
    setSelected(new Set())
  }
  const batchUpdate = (): void => {
    if (updatableRows.length === 0) return
    openDialog(updatableRows.map((row) => ({ name: row.name, action: 'update' as const })))
  }
  const batchUninstall = (): void => {
    openDialog(uninstallSelected.map((row) => ({ name: row.name, action: 'uninstall' as const })))
    setSelected(new Set())
  }

  const rowActions = (row: PluginRow): ReactElement => {
    const local = row.local
    const remote = row.remote
    const buttons: ReactElement[] = []
    const disabled = busy
    const canLocalInstall = local !== undefined && !local.isSelf && local.hasLocalDir
    if (row.status === 'self') return <span className="drw-hint">{t('plugins.selfHint')}</span>
    if (attached) {
      if (remote === undefined && local !== undefined && canLocalInstall) {
        buttons.push(
          <button key="install" className="drw-btn drw-btn-sm drw-btn-primary" onClick={() => openDialog([{ name: row.name, action: 'install' }])} disabled={disabled}>
            {t('plugins.install')}
          </button>,
        )
      }
      if (remote !== undefined) {
        buttons.push(
          <button key="uninstall" className="drw-btn drw-btn-sm drw-btn-danger" onClick={() => openDialog([{ name: row.name, action: 'uninstall' }])} disabled={disabled}>
            {t('plugins.uninstall')}
          </button>,
        )
      }
      if (buttons.length === 0) {
        if (local !== undefined && !canLocalInstall) return <span className="drw-hint">{t('plugins.localDirMissing')}</span>
        return <span className="drw-hint">—</span>
      }
      return <div className="drw-row-actions">{buttons}</div>
    }
    if (local !== undefined && canLocalInstall) {
      if (remote === undefined) {
        buttons.push(
          <button key="install" className="drw-btn drw-btn-sm drw-btn-primary" onClick={() => openDialog([{ name: row.name, action: 'install' }])} disabled={disabled}>
            {t('plugins.install')}
          </button>,
        )
      } else {
        if (row.status === 'version-mismatch' || row.status === 'disabled' || row.status === 'error') {
          buttons.push(
            <button key="install" className="drw-btn drw-btn-sm drw-btn-primary" onClick={() => openDialog([{ name: row.name, action: 'update' }])} disabled={disabled}>
              {row.status === 'version-mismatch' ? t('plugins.update') : t('plugins.reinstall')}
            </button>,
          )
        }
        buttons.push(
          <button key="sync" className="drw-btn drw-btn-sm" onClick={() => openDialog([{ name: row.name, action: 'sync' }])} disabled={disabled}>
            {t('plugins.syncConfigData')}
          </button>,
        )
      }
    } else if (local !== undefined && !local.isSelf && !local.hasLocalDir) {
      buttons.push(
        <span key="nodir" className="drw-hint">
          {t('plugins.localDirMissing')}
        </span>,
      )
    }
    if (remote !== undefined) {
      buttons.push(
        <button key="uninstall" className="drw-btn drw-btn-sm drw-btn-danger" onClick={() => openDialog([{ name: row.name, action: 'uninstall' }])} disabled={disabled}>
          {t('plugins.uninstall')}
        </button>,
      )
    }
    return <div className="drw-row-actions">{buttons}</div>
  }

  return (
    <div className="drw-page">
      <div className="drw-page-ops">
      <div className="drw-toolbar">
        <label className="drw-hint" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {t('plugins.targetMachine')}
          <select className="drw-select" style={{ width: 'auto', minWidth: 220 }} value={machineId} onChange={(event) => setMachineId(event.target.value)} disabled={machines.length === 0}>
            {machines.length === 0 && <option value="">{t('plugins.noMachinesOption')}</option>}
            {machines.map((item) => (
              <option value={item.id} key={item.id}>
                {t('plugins.machineOption', {
                  name: item.name,
                  state:
                    item.status.state === 'connected'
                      ? t('state.connected')
                      : item.status.state === 'failed'
                        ? t('state.failed')
                        : t('state.disconnected'),
                  target:
                    item.source === 'attach'
                      ? t('attach.badge')
                      : item.source === 'wsl'
                        ? `WSL · ${item.distro ?? item.name}`
                        : `${item.user}@${item.host}`,
                })}
              </option>
            ))}
          </select>
        </label>
        <button className="drw-btn" onClick={refreshPlugins} disabled={!connected || loading}>
          {t('common.refresh')}
        </button>
        <button
          className="drw-btn drw-btn-primary"
          onClick={() => openDialog(missingInstallable.map((row) => ({ name: row.name, action: 'install' as const })))}
          disabled={!connected || busy || missingInstallable.length === 0}
        >
          {t('plugins.installAllMissing', { count: missingInstallable.length })}
        </button>
        <button
          className="drw-btn"
          onClick={batchUpdate}
          disabled={!connected || busy || attached || updatableRows.length === 0}
        >
          {t('plugins.batchUpdate', { count: updatableRows.length })}
        </button>
        <button
          className="drw-btn"
          onClick={batchInstall}
          disabled={!connected || busy || installableSelected.length === 0}
        >
          {t('plugins.batchInstall', { count: installableSelected.length })}
        </button>
        <button
          className="drw-btn drw-btn-danger"
          onClick={batchUninstall}
          disabled={!connected || busy || uninstallSelected.length === 0}
        >
          {t('plugins.batchUninstall', { count: uninstallSelected.length })}
        </button>
        <span className="drw-hint" style={{ marginLeft: 'auto' }}>
          {attached
            ? t('plugins.externalReadonlyMode')
            : t('plugins.defaultPolicy', {
                config: settings.defaultSyncConfig ? t('common.on') : t('common.off'),
                data: settings.defaultSyncData ? t('common.on') : t('common.off'),
              })}
        </span>
      </div>
      </div>

      <div className="drw-page-scroll">
      {machines.length === 0 && <div className="drw-empty">{t('plugins.noMachines')}</div>}

      {machine !== undefined && !connected && (
        <div className="drw-panel">
          <div className="drw-panel-title">
            <span className="drw-dot" data-state={machine.status.state} />
            {t('plugins.notConnected', { name: machine.name })}
          </div>
          <div className="drw-hint" style={{ marginBottom: 10 }}>
            {machine.status.state === 'failed' && machine.status.message !== undefined
              ? machine.status.message
              : t('plugins.connectHint')}
          </div>
          <button className="drw-btn drw-btn-primary" onClick={() => props.onConnect(machine.id)} disabled={busy}>
            {busy ? t('common.connecting') : t('common.connect')}
          </button>
        </div>
      )}

      {connected && error !== undefined && (
        <div className="drw-errorbox">
          {t('plugins.loadFailed', { message: error })}{' '}
          <button className="drw-btn drw-btn-sm" onClick={refreshPlugins}>
            {t('common.retry')}
          </button>
        </div>
      )}
      {connected && loading && data === undefined && <div className="drw-hint">{t('plugins.loading')}</div>}
      {connected && attached && data !== undefined && (
        <div className="drw-warnbox">{t('plugins.externalBanner')}</div>
      )}
      {connected && data !== undefined && (
        <div className="drw-panel" style={{ padding: '4px 6px' }}>
          <table className="drw-table">
            <thead>
              <tr>
                <th style={{ width: 34 }}>
                  <SelectAllCheckbox
                    checked={allSelected}
                    indeterminate={someSelected && !allSelected}
                    onChange={toggleAll}
                    disabled={!connected || selectableRows.length === 0}
                    title={t('plugins.selectAll')}
                  />
                </th>
                <th style={{ width: '32%' }}>{t('plugins.colPlugin')}</th>
                <th>{t('plugins.colLocalVersion')}</th>
                <th>{t('plugins.colRemoteStatus')}</th>
                <th>{t('plugins.colRemoteVersion')}</th>
                <th style={{ width: '30%' }}>{t('plugins.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => {
                const local = row.local
                const remote = row.remote
                return (
                  <tr key={row.name}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selected.has(row.name)}
                        disabled={!connected || busy || !isSelectable(row)}
                        onChange={() => toggleRow(row.name)}
                        title={isSelectable(row) ? t('plugins.selectRow') : t('plugins.rowNotSelectable')}
                      />
                    </td>
                    <td>
                      <div className="drw-plugin-name">
                        <span>{pluginTitle(row)}</span>
                        {local?.official === true && <span className="drw-badge">{t('plugins.official')}</span>}
                      </div>
                      {local !== undefined && local.title !== row.name && <div className="drw-plugin-desc drw-mono">{row.name}</div>}
                      {row.description !== '' && <div className="drw-plugin-desc">{row.description}</div>}
                      {remote?.error !== undefined && <div className="drw-plugin-desc" style={{ color: 'var(--drw-danger)' }}>{t('plugins.remoteError', { message: remote.error })}</div>}
                    </td>
                    <td>
                      {local === undefined ? (
                        <span className="drw-hint">—</span>
                      ) : (
                        <div>
                          <span className="drw-mono">{local.version || t('plugins.unknown')}</span>
                          <div className="drw-hint">
                            {local.isSelf ? t('plugins.localOnly') : local.hasLocalDir ? t('plugins.npmInstallable') : t('plugins.localDirMissing')}
                            {local.source !== undefined && local.source !== local.name ? ` · ${local.source}` : ''}
                          </div>
                        </div>
                      )}
                    </td>
                    <td>
                      <span className="drw-badge" data-tone={STATUS_TONE[row.status]}>
                        {t(STATUS_KEY[row.status])}
                      </span>
                      {remote !== undefined && remote.installed && !remote.enabled && row.status !== 'disabled' && (
                        <div className="drw-hint">{t('plugins.remoteDisabled')}</div>
                      )}
                    </td>
                    <td>
                      {remote?.version !== undefined ? <span className="drw-mono">{remote.version}</span> : <span className="drw-hint">—</span>}
                    </td>
                    <td>{rowActions(row)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {data.rows.length === 0 && <div className="drw-empty" style={{ margin: 12 }}>{t('plugins.empty')}</div>}
        </div>
      )}

      {connected && data !== undefined && (
        <div className="drw-hint">
          {t('plugins.footerHint')}
        </div>
      )}

      </div>

      {dialog !== undefined && machine !== undefined && (
        <PlanDialog
          machineId={machine.id}
          machineName={machine.name}
          items={dialog.items}
          settings={settings}
          onClose={() => setDialog(undefined)}
          onApply={props.onApply}
          onToast={props.onToast}
          attached={attached}
        />
      )}
    </div>
  )
}
