import { useEffect, useState, type ReactElement } from 'react'

import type { Settings } from '../shared/types'
import { apiGet, apiPut } from './api'
import { localeTag, useI18n } from './i18n'

export function SettingsSection(props: { embedded?: boolean; onSaved?: (settings: Settings) => void } = {}): ReactElement {
  const t = useI18n()
  const [settings, setSettings] = useState<Settings | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<number | undefined>()

  useEffect(() => {
    let cancelled = false
    apiGet<Settings>('/settings')
      .then((value) => {
        if (!cancelled) setSettings(value)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      cancelled = true
    }
  }, [])

  const update = <K extends keyof Settings>(key: K, value: Settings[K]): void => {
    setSettings((current) => (current === undefined ? current : { ...current, [key]: value }))
    setSavedAt(undefined)
  }

  const save = async (): Promise<void> => {
    if (settings === undefined) return
    setSaving(true)
    setError(undefined)
    try {
      const next = await apiPut<Settings>('/settings', settings)
      setSettings(next)
      setSavedAt(Date.now())
      props.onSaved?.(next)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  const embedded = props.embedded === true

  if (settings === undefined) {
    const loading = (
      <div className="drw-hint">
        {error === undefined ? t('settings.loading') : t('settings.loadFailed', { message: error })}
      </div>
    )
    if (embedded) {
      return (
        <div className="drw-page">
          <div className="drw-page-scroll">{loading}</div>
        </div>
      )
    }
    return (
      <div className="drw-root drw-settings" style={{ height: 'auto', minHeight: 0, overflow: 'visible', padding: '6px 0 20px' }}>
        {loading}
      </div>
    )
  }

  const actions = (
    <div className="drw-settings">
      <div className="drw-settings-actions">
        <button className="drw-btn drw-btn-primary" onClick={() => { void save() }} disabled={saving}>
          {saving ? t('common.saving') : t('settings.save')}
        </button>
        {savedAt !== undefined && (
          <span className="drw-hint">
            {t('settings.saved', { time: new Date(savedAt).toLocaleTimeString(localeTag(), { hour12: false }) })}
          </span>
        )}
        {error !== undefined && (
          <span className="drw-hint" style={{ color: 'var(--drw-danger)' }}>
            {t('settings.saveFailed', { message: error })}
          </span>
        )}
      </div>
    </div>
  )

  const panels = (
    <div className="drw-settings">
      <div className="drw-panel">
        <div className="drw-panel-title">{t('settings.credentials.title')}</div>
        <div className="drw-field">
          <label htmlFor="drw-credential-mode">{t('settings.credentials.source')}</label>
          <select
            id="drw-credential-mode"
            className="drw-select"
            value={settings.credentialMode}
            onChange={(event) => update('credentialMode', event.target.value as Settings['credentialMode'])}
          >
            <option value="remote-native">{t('settings.credentials.remoteNative')}</option>
            <option value="local-env">{t('settings.credentials.localEnv')}</option>
            <option value="local-proxy" disabled>
              {t('settings.credentials.localProxy')}
            </option>
          </select>
          <span className="drw-hint">{t('settings.credentials.hint')}</span>
        </div>
      </div>

      <div className="drw-panel">
        <div className="drw-panel-title">{t('settings.sync.title')}</div>
        <div className="drw-field">
          <label className="drw-check">
            <input
              type="checkbox"
              checked={settings.defaultSyncConfig}
              onChange={(event) => update('defaultSyncConfig', event.target.checked)}
            />
            {t('settings.sync.config')}
          </label>
          <label className="drw-check">
            <input
              type="checkbox"
              checked={settings.defaultSyncData}
              onChange={(event) => update('defaultSyncData', event.target.checked)}
            />
            {t('settings.sync.data')}
          </label>
        </div>
        <div className="drw-field">
          <label htmlFor="drw-conflict">{t('settings.sync.conflict')}</label>
          <select
            id="drw-conflict"
            className="drw-select"
            value={settings.defaultConflictPolicy}
            onChange={(event) => update('defaultConflictPolicy', event.target.value as Settings['defaultConflictPolicy'])}
          >
            <option value="keepRemote">{t('policy.keepRemote')}</option>
            <option value="overwriteRemote">{t('policy.overwriteRemote')}</option>
          </select>
        </div>
      </div>

      <div className="drw-panel">
        <div className="drw-panel-title">{t('settings.window.title')}</div>
        <div className="drw-field">
          <label htmlFor="drw-window-mode">{t('settings.window.mode')}</label>
          <select
            id="drw-window-mode"
            className="drw-select"
            value={settings.windowMode}
            onChange={(event) => update('windowMode', event.target.value as Settings['windowMode'])}
          >
            <option value="auto">{t('settings.window.auto')}</option>
            <option value="overlay">{t('settings.window.overlay')}</option>
            <option value="external-browser">{t('settings.window.externalBrowser')}</option>
          </select>
          <span className="drw-hint">{t('settings.window.hint')}</span>
        </div>
      </div>

      <div className="drw-panel">
        <div className="drw-panel-title">{t('settings.runtime.title')}</div>
        <div className="drw-grid">
          <div className="drw-field">
            <label htmlFor="drw-remote-root">{t('settings.runtime.root')}</label>
            <input
              id="drw-remote-root"
              className="drw-input drw-mono"
              value={settings.remoteRoot}
              onChange={(event) => update('remoteRoot', event.target.value)}
              placeholder="~/.dsh-remote-workspace"
            />
          </div>
          <div className="drw-field">
            <label htmlFor="drw-profile-name">{t('settings.runtime.profileName')}</label>
            <input
              id="drw-profile-name"
              className="drw-input drw-mono"
              value={settings.profileName}
              onChange={(event) => update('profileName', event.target.value)}
              placeholder="remote"
            />
          </div>
          <div className="drw-field">
            <label htmlFor="drw-dsh-version">{t('settings.runtime.dshVersion')}</label>
            <input
              id="drw-dsh-version"
              className="drw-input drw-mono"
              value={settings.dshVersionOverride}
              onChange={(event) => update('dshVersionOverride', event.target.value)}
              placeholder="0.3.0-rc.3"
            />
          </div>
        </div>
        <span className="drw-hint">{t('settings.runtime.hint')}</span>
      </div>
    </div>
  )

  if (embedded) {
    return (
      <div className="drw-page">
        <div className="drw-page-ops">{actions}</div>
        <div className="drw-page-scroll">{panels}</div>
      </div>
    )
  }

  return (
    <div className="drw-root drw-settings" style={{ height: 'auto', minHeight: 0, overflow: 'visible', padding: '6px 0 20px' }}>
      {actions}
      {panels}
    </div>
  )
}
