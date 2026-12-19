import { useEffect, useMemo, useState, type ReactElement } from 'react'

import type { ApplyRequest, ConflictPolicy, PlanResult, Settings } from '../shared/types'
import { apiPost } from './api'
import { useI18n, type I18nKey } from './i18n'

export interface PlanDialogItem {
  name: string
  action: 'install' | 'update' | 'sync' | 'uninstall'
}

interface RowState extends PlanDialogItem {
  syncConfig: boolean
  syncData: boolean
}

const ACTION_KEY: Record<PlanDialogItem['action'], I18nKey> = {
  install: 'action.install',
  update: 'action.update',
  sync: 'action.sync',
  uninstall: 'action.uninstall',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

export function PlanDialog(props: {
  machineId: string
  machineName: string
  items: PlanDialogItem[]
  settings: Settings
  onClose: () => void
  onApply: (machineId: string, body: ApplyRequest) => Promise<void>
  onToast: (message: string) => void
  /** Target is an attached external runtime: no config/data sync and requires a second explicit confirmation. */
  attached?: boolean
}): ReactElement {
  const t = useI18n()
  const attached = props.attached === true
  const [rows, setRows] = useState<RowState[]>(() =>
    props.items.map((item) => ({
      ...item,
      syncConfig: attached || item.action === 'uninstall' ? false : props.settings.defaultSyncConfig,
      syncData: attached || item.action === 'uninstall' ? false : props.settings.defaultSyncData,
    })),
  )
  const [conflictPolicy, setConflictPolicy] = useState<ConflictPolicy>(props.settings.defaultConflictPolicy)
  const [plan, setPlan] = useState<PlanResult | undefined>()
  const [planLoading, setPlanLoading] = useState(false)
  const [planError, setPlanError] = useState<string | undefined>()
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | undefined>()
  const [confirming, setConfirming] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)

  const requestPlugins = useMemo(
    () =>
      rows.map((row) => ({
        name: row.name,
        action: row.action,
        syncConfig: attached || row.action === 'uninstall' ? false : row.syncConfig,
        syncData: attached || row.action === 'uninstall' ? false : row.syncData,
      })),
    [rows],
  )

  useEffect(() => {
    let cancelled = false
    setPlanLoading(true)
    setPlanError(undefined)
    apiPost<PlanResult>('/plugins/plan', { machineId: props.machineId, conflictPolicy, plugins: requestPlugins })
      .then((result) => {
        if (!cancelled) setPlan(result)
      })
      .catch((error: unknown) => {
        if (!cancelled) setPlanError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!cancelled) setPlanLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [props.machineId, conflictPolicy, requestPlugins])

  const toggle = (name: string, key: 'syncConfig' | 'syncData'): void => {
    setRows((current) => current.map((row) => (row.name === name ? { ...row, [key]: !row[key] } : row)))
  }

  const blocked = plan !== undefined && plan.items.some((item) => !item.canInstall)
  const disabled = submitting || planLoading || plan === undefined || blocked

  const doApply = async (): Promise<void> => {
    setSubmitting(true)
    setSubmitError(undefined)
    try {
      await props.onApply(props.machineId, {
        conflictPolicy,
        plugins: requestPlugins,
        ...(plan === undefined ? {} : { planId: plan.planId }),
        ...(attached ? { confirmExternal: true } : {}),
      })
      props.onToast(t('plan.startedToast'))
      props.onClose()
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const submit = (): void => {
    if (attached) {
      setAcknowledged(false)
      setConfirming(true)
      return
    }
    void doApply()
  }

  return (
    <>
    <div className="drw-modal-mask" onClick={(event) => { if (event.target === event.currentTarget && !submitting) props.onClose() }}>
      <div className="drw-modal" role="dialog" aria-modal="true">
        <div className="drw-modal-head">
          <div>
            <div className="drw-modal-title">
              {rows.length === 1
                ? `${t(ACTION_KEY[rows[0]!.action])} · ${rows[0]!.name}`
                : t('plan.titleBatch', { count: rows.length })}
            </div>
            <div className="drw-hint">{t('plan.target', { name: props.machineName })}</div>
          </div>
          <button className="drw-btn drw-btn-sm drw-btn-ghost" onClick={props.onClose} disabled={submitting}>
            ✕
          </button>
        </div>
        <div className="drw-modal-body">
          {attached && <div className="drw-warnbox">{t('plan.externalWarning')}</div>}
          {planLoading && plan === undefined && <div className="drw-hint">{t('plan.generating')}</div>}
          {planError !== undefined && <div className="drw-errorbox">{t('plan.failed', { message: planError })}</div>}
          {rows.map((row) => {
            const item = plan?.items.find((entry) => entry.name === row.name)
            const skipped = item?.dataFiles.filter((file) => file.skipped !== undefined) ?? []
            const included = item?.dataFiles.filter((file) => file.skipped === undefined) ?? []
            const excludedText = skipped.length > 0 ? t('plan.dataPreviewExcluded', { count: skipped.length }) : ''
            return (
              <div className="drw-card" key={row.name}>
                <div className="drw-card-head">
                  <div>
                    <div className="drw-card-title">
                      <span>{row.name}</span>
                      <span className="drw-badge" data-tone={row.action === 'uninstall' ? 'danger' : 'accent'}>
                        {t(ACTION_KEY[row.action])}
                      </span>
                      {item?.localVersion !== undefined && <span className="drw-badge">{t('plan.localVersion', { version: item.localVersion })}</span>}
                      {item?.remoteVersion !== undefined && <span className="drw-badge">{t('plan.remoteVersion', { version: item.remoteVersion })}</span>}
                    </div>
                  </div>
                  {!attached && row.action !== 'uninstall' && (
                    <div className="drw-card-actions">
                      <label className="drw-check">
                        <input type="checkbox" checked={row.syncConfig} onChange={() => toggle(row.name, 'syncConfig')} />
                        {t('sync.config')}
                      </label>
                      <label className="drw-check">
                        <input type="checkbox" checked={row.syncData} onChange={() => toggle(row.name, 'syncData')} />
                        {t('sync.data')}
                      </label>
                    </div>
                  )}
                </div>
                {item !== undefined && (
                  <div style={{ marginTop: 8 }}>
                    {item.notes.map((note, index) => (
                      <div className="drw-hint" key={index}>
                        · {note}
                      </div>
                    ))}
                    {!item.canInstall && (
                      <div className="drw-warnbox" style={{ marginTop: 8, marginBottom: 0 }}>
                        {t('plan.blocked')}
                      </div>
                    )}
                    {row.action !== 'uninstall' && row.syncConfig && item.configEntries.length > 0 && (
                      <details style={{ marginTop: 8 }}>
                        <summary className="drw-hint" style={{ cursor: 'pointer' }}>
                          {t('plan.configPreview', { count: item.configEntries.length })}
                        </summary>
                        {item.configEntries.map((entry, index) => (
                          <div key={index} style={{ marginTop: 6 }}>
                            <div className="drw-hint drw-mono">{entry.key}</div>
                            <pre className="drw-pre">{entry.yaml || t('plan.emptyConfig')}</pre>
                          </div>
                        ))}
                      </details>
                    )}
                    {row.action !== 'uninstall' && row.syncData && item.dataFiles.length > 0 && (
                      <details style={{ marginTop: 8 }} open={included.length + skipped.length <= 8}>
                        <summary className="drw-hint" style={{ cursor: 'pointer' }}>
                          {t('plan.dataPreview', {
                            included: included.length,
                            bytes: formatBytes(item.dataTotalBytes),
                            excluded: excludedText,
                          })}
                        </summary>
                        <div className="drw-list" style={{ marginTop: 6 }}>
                          {[...included, ...skipped].map((file) => (
                            <div className="drw-file-row" key={file.path}>
                              <span className="drw-mono" style={{ wordBreak: 'break-all' }}>
                                {file.path}
                                {file.sqlite && file.skipped === undefined ? (
                                  <span className="drw-badge" style={{ marginLeft: 6 }} data-tone="accent">
                                    {t('plan.sqliteSnapshot')}
                                  </span>
                                ) : null}
                              </span>
                              <span className="drw-hint" style={{ flex: 'none' }}>
                                {file.skipped !== undefined ? t('plan.skipped', { reason: file.skipped }) : formatBytes(file.size)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {plan !== undefined && plan.warnings.length > 0 && (
            <div className="drw-warnbox">
              {plan.warnings.map((warning, index) => (
                <div key={index}>· {warning}</div>
              ))}
            </div>
          )}
          <div className="drw-hint" style={{ marginTop: 6 }}>
            {attached ? t('plan.externalFooterHint') : t('plan.footerHint')}
          </div>
        </div>
        <div className="drw-modal-foot">
          {submitError !== undefined && <span className="drw-hint" style={{ color: 'var(--drw-danger)', marginRight: 'auto' }}>{submitError}</span>}
          {!attached && (
            <label className="drw-hint" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 'auto' }}>
              {t('plan.conflictPolicy')}
              <select
                className="drw-select"
                style={{ width: 'auto', minHeight: 30, padding: '3px 8px' }}
                value={conflictPolicy}
                onChange={(event) => setConflictPolicy(event.target.value === 'overwriteRemote' ? 'overwriteRemote' : 'keepRemote')}
              >
                <option value="keepRemote">{t('policy.keepRemote')}</option>
                <option value="overwriteRemote">{t('policy.overwriteRemote')}</option>
              </select>
            </label>
          )}
          <button className="drw-btn" onClick={props.onClose} disabled={submitting}>
            {t('common.cancel')}
          </button>
          <button className="drw-btn drw-btn-primary" onClick={submit} disabled={disabled}>
            {submitting ? t('plan.submitting') : t('plan.submit')}
          </button>
        </div>
      </div>
    </div>
    {attached && confirming && (
      <div className="drw-modal-mask" style={{ zIndex: 4100 }} onClick={(event) => { if (event.target === event.currentTarget && !submitting) setConfirming(false) }}>
        <div className="drw-modal" role="alertdialog" aria-modal="true" style={{ width: 'min(520px, 100%)' }}>
          <div className="drw-modal-head">
            <div>
              <div className="drw-modal-title">{t('plan.externalConfirmTitle')}</div>
              <div className="drw-hint">{t('plan.target', { name: props.machineName })}</div>
            </div>
          </div>
          <div className="drw-modal-body">
            <div className="drw-warnbox">{t('plan.externalConfirmImpact')}</div>
            <div className="drw-list" style={{ marginTop: 10 }}>
              {requestPlugins.map((item) => {
                const planned = plan?.items.find((entry) => entry.name === item.name)
                return (
                  <div key={item.name} className="drw-file-row">
                    <span>
                      <span className="drw-badge" data-tone={item.action === 'uninstall' ? 'danger' : 'accent'}>{t(ACTION_KEY[item.action])}</span>{' '}
                      <span className="drw-mono">{item.name}</span>
                      {planned?.localVersion !== undefined && item.action !== 'uninstall' ? ` @ ${planned.localVersion}` : ''}
                    </span>
                  </div>
                )
              })}
            </div>
            <div className="drw-hint" style={{ marginTop: 10 }}>{t('plan.externalConfirmNetworkHint')}</div>
            <label className="drw-check" style={{ marginTop: 10 }}>
              <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} disabled={submitting} />
              {t('plan.externalConfirmCheck')}
            </label>
            {submitError !== undefined && <div className="drw-errorbox" style={{ marginTop: 8 }}>{submitError}</div>}
          </div>
          <div className="drw-modal-foot">
            <button className="drw-btn" autoFocus onClick={() => setConfirming(false)} disabled={submitting}>
              {t('common.cancel')}
            </button>
            <button className="drw-btn drw-btn-primary" onClick={() => { void doApply() }} disabled={!acknowledged || submitting}>
              {submitting ? t('plan.submitting') : t('plan.externalConfirmButton')}
            </button>
          </div>
        </div>
      </div>
    )}
    </>
  )
}
