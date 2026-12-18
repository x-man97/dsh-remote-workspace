import { useEffect, useState, useSyncExternalStore, type ReactElement } from 'react'

import type { OperationSnapshot, OpStep } from '../shared/types'
import { localeTag, useI18n, type I18nKey } from './i18n'
import { clearFinishedOperations, getShellState, removeOperation, retryApproveBuilds, subscribeShell } from './shell'

const STATE_KEY: Record<OperationSnapshot['state'], I18nKey> = {
  running: 'opState.running',
  done: 'opState.done',
  error: 'opState.error',
}

function toneOf(state: OperationSnapshot['state']): string {
  return state === 'done' ? 'ok' : state === 'error' ? 'danger' : 'warn'
}

function formatTime(ts: number | undefined): string {
  if (ts === undefined) return ''
  return new Date(ts).toLocaleTimeString(localeTag(), { hour12: false })
}

function StepRow({ step }: { step: OpStep }): ReactElement {
  const glyph = step.state === 'done' ? '✓' : step.state === 'error' ? '✕' : step.state === 'skipped' ? '–' : ''
  return (
    <div className="drw-step" data-state={step.state}>
      <span className="drw-step-icon">{glyph}</span>
      <div style={{ minWidth: 0 }}>
        <div>{step.label}</div>
        {step.detail !== undefined && step.detail !== '' && (
          <div className="drw-hint" style={{ wordBreak: 'break-word' }}>
            {step.detail}
          </div>
        )}
      </div>
    </div>
  )
}

/** "操作日志" tab: recent operations with live steps and full logs. */
export function LogsView(): ReactElement {
  const t = useI18n()
  const shell = useSyncExternalStore(subscribeShell, getShellState)
  const operations = shell.operations
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (operations.length === 0) {
      setSelectedId(undefined)
      return
    }
    if (selectedId === undefined || !operations.some((item) => item.opId === selectedId)) {
      setSelectedId(operations[0]!.opId)
    }
  }, [operations, selectedId])

  const finishedCount = operations.filter((op) => op.state !== 'running').length
  const logHint = (
    <div className="drw-page-ops">
      <div className="drw-toolbar">
        <span className="drw-hint">{t('logs.hint')}</span>
        {finishedCount > 0 && (
          <button
            className="drw-btn drw-btn-sm drw-btn-danger"
            style={{ marginLeft: 'auto' }}
            onClick={() => {
              if (window.confirm(t('logs.clearAllConfirm'))) clearFinishedOperations()
            }}
          >
            {t('logs.clearAll')}
          </button>
        )}
      </div>
    </div>
  )

  if (operations.length === 0) {
    return (
      <div className="drw-page">
        {logHint}
        <div className="drw-page-scroll">
          <div className="drw-empty">
            {t('logs.empty')}
          </div>
        </div>
      </div>
    )
  }

  const selected = operations.find((item) => item.opId === selectedId) ?? operations[0]!
  const canRetry = selected.state === 'error' && selected.errorCode === 'BUILD_APPROVAL_REQUIRED'
  const retried = shell.approvalRetried[selected.opId] === true
  const selectedBadgeKey: I18nKey = retried ? 'opState.retried' : STATE_KEY[selected.state]
  const selectedTone = retried ? 'ok' : toneOf(selected.state)

  return (
    <div className="drw-page">
      {logHint}
      <div className="drw-page-scroll">
    <div className="drw-logs-layout">
      <div className="drw-log-list">
        {operations.map((op) => {
          const opRetried = shell.approvalRetried[op.opId] === true
          const badgeKey: I18nKey = opRetried ? 'opState.retried' : STATE_KEY[op.state]
          const badgeTone = opRetried ? 'ok' : toneOf(op.state)
          return (
            <div className="drw-log-item-wrap" key={op.opId}>
              <button
                className="drw-log-item"
                data-active={op.opId === selected.opId}
                onClick={() => setSelectedId(op.opId)}
              >
                <div className="drw-log-item-title">{op.title}</div>
                <div className="drw-log-item-meta">
                  <span className="drw-badge" data-tone={badgeTone}>
                    {t(badgeKey)}
                  </span>
                  <span>{formatTime(op.startedAt)}</span>
                </div>
              </button>
              {op.state !== 'running' && (
                <button
                  type="button"
                  className="drw-log-item-del"
                  title={t('logs.delete')}
                  aria-label={t('logs.delete')}
                  onClick={() => removeOperation(op.opId)}
                >
                  ×
                </button>
              )}
            </div>
          )
        })}
      </div>

      <div className="drw-panel drw-log-detail">
        <div className="drw-card-head">
          <div style={{ minWidth: 0 }}>
            <div className="drw-panel-title" style={{ marginBottom: 4 }}>
              <span style={{ wordBreak: 'break-word' }}>{selected.title}</span>
              <span className="drw-badge" data-tone={selectedTone}>
                {t(selectedBadgeKey)}
              </span>
            </div>
            <div className="drw-hint">
              {t('logs.started', { time: formatTime(selected.startedAt) })}
              {selected.finishedAt !== undefined ? ` · ${t('logs.finished', { time: formatTime(selected.finishedAt) })}` : ''} · {selected.opId}
            </div>
          </div>
          <button
            className="drw-btn drw-btn-sm drw-btn-danger"
            onClick={() => removeOperation(selected.opId)}
            disabled={selected.state === 'running'}
          >
            {t('logs.delete')}
          </button>
        </div>

        {selected.steps.length > 0 && (
          <div style={{ marginTop: 12 }}>
            {selected.steps.map((step) => (
              <StepRow key={step.id} step={step} />
            ))}
          </div>
        )}

        {selected.error !== undefined && (
          <div className="drw-errorbox" style={{ marginTop: 12, marginBottom: 0, wordBreak: 'break-word' }}>
            {selected.error}
            {retried && (
              <div className="drw-hint" style={{ marginTop: 6 }}>
                {t('logs.retriedNote')}
              </div>
            )}
            {canRetry && (
              <div style={{ marginTop: 8 }}>
                <button
                  className="drw-btn drw-btn-primary drw-btn-sm"
                  disabled={retried}
                  onClick={() => {
                    void retryApproveBuilds(selected.opId).then((newOpId) => {
                      if (newOpId !== undefined) setSelectedId(newOpId)
                    })
                  }}
                >
                  {retried ? t('logs.approveBuildsRetried') : t('logs.approveBuilds')}
                </button>
              </div>
            )}
          </div>
        )}

        <div style={{ marginTop: 12 }}>
          <div className="drw-hint" style={{ marginBottom: 4 }}>
            {t('logs.count', { count: selected.logs.length })}
          </div>
          <pre className="drw-pre" style={{ maxHeight: 380 }}>
            {selected.logs.length > 0 ? selected.logs.join('\n') : t('logs.emptyLogs')}
          </pre>
        </div>
      </div>
    </div>
      </div>
    </div>
  )
}
