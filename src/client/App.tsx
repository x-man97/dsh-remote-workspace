import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react'

import type { CredentialMode, MachineConnectionPatch, MachineStateView, RemoteConnectionConfig } from '../shared/types'
import { applyHostOrder } from '../shared/host-order'
import { hasRunningOperation, runningOperationMachineIds } from '../shared/operation-state'
import { apiGet, apiPost } from './api'
import { useI18n } from './i18n'
import { LogsView } from './LogsView'
import { RemotePluginsView } from './RemotePluginsView'
import { SettingsSection } from './SettingsSection'
import {
  applyPlugins,
  connectMachineInBackground,
  disconnectMachine,
  getShellState,
  openRemote,
  setPanelTab,
  shellToast,
  stopMachineRuntime,
  subscribeShell,
} from './shell'
import { WorkspacesView } from './WorkspacesView'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function App(): ReactElement {
  const t = useI18n()
  const [view, setView] = useState<MachineStateView | undefined>()
  const [loadError, setLoadError] = useState<string | undefined>()
  const shell = useSyncExternalStore(subscribeShell, getShellState)
  const tab = shell.panelTab
  const setTab = setPanelTab
  const machineOrderQueueRef = useRef<Promise<void>>(Promise.resolve())

  const refresh = useCallback(async () => {
    try {
      const next = await apiGet<MachineStateView>('/state')
      setView(next)
      setLoadError(undefined)
    } catch (error) {
      setLoadError(messageOf(error))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Operations run in the persistent shell store; refresh the local view when one settles.
  useEffect(() => {
    if (shell.refreshTick === 0) return
    void refresh()
  }, [shell.refreshTick, refresh])

  const onConnect = useCallback(
    (machineId: string) => {
      connectMachineInBackground(machineId, (snap) => {
        if (snap.state !== 'done') return
        const machine = view?.machines.find((item) => item.id === machineId)
        if (machine === undefined) return
        void openRemote(
          { ...machine, status: { ...machine.status, state: 'connected' } },
          view?.settings.windowMode ?? 'auto',
        )
      })
    },
    [view],
  )

  // The Remote Plugins page only needs the connection to read/write remote plugins;
  // it must not pop open a remote window or tab as a side effect of connecting.
  const onConnectFromPlugins = useCallback((machineId: string) => {
    connectMachineInBackground(machineId)
  }, [])

  const onDisconnect = useCallback(
    (machineId: string) => {
      void disconnectMachine(machineId)
        .then(() => refresh())
        .catch((error: unknown) => shellToast(messageOf(error)))
    },
    [refresh],
  )

  const onStopRuntime = useCallback((machineId: string) => {
    stopMachineRuntime(machineId)
  }, [])

  const onOpen = useCallback(
    (machine: Parameters<typeof openRemote>[0]) => {
      void openRemote(machine, view?.settings.windowMode ?? 'auto')
    },
    [view?.settings.windowMode],
  )

  const onSaveMachineConfig = useCallback(
    async (
      machineId: string,
      patch: {
        installNetwork: 'tunnel' | 'direct'
        npmRegistry?: string
        nodeMirror?: string
        envVars?: Record<string, string>
        credentialMode: CredentialMode
        remoteConnection: RemoteConnectionConfig
        keepRunningRuntime: boolean
        connection?: MachineConnectionPatch
      },
    ) => {
      await apiPost('/machines/config', {
        machineId,
        installNetwork: patch.installNetwork,
        ...(patch.npmRegistry === undefined ? {} : { npmRegistry: patch.npmRegistry }),
        ...(patch.nodeMirror === undefined ? {} : { nodeMirror: patch.nodeMirror }),
        ...(patch.envVars === undefined ? {} : { envVars: patch.envVars }),
        credentialMode: patch.credentialMode,
        remoteConnection: patch.remoteConnection,
        keepRunningRuntime: patch.keepRunningRuntime,
      })
      if (patch.connection !== undefined) {
        await apiPost('/machines/connection', { machineId, ...patch.connection })
      }
      await refresh()
    },
    [refresh],
  )

  const busyMachineIds = runningOperationMachineIds(shell.operations)
  const interruptibleMachineIds = runningOperationMachineIds(shell.operations, 'connect')
  const onAbortConnect = useCallback(
    (machineId: string) => {
      void apiPost('/connect/abort', { machineId })
        .then(() => refresh())
        .catch((error: unknown) => shellToast(messageOf(error)))
    },
    [refresh],
  )
  const onReorderMachines = useCallback(
    (machineIds: string[]) => {
      setView((current) =>
        current === undefined ? current : { ...current, machines: applyHostOrder(current.machines, machineIds) },
      )
      const task = machineOrderQueueRef.current.then(async () => {
        try {
          await apiPost('/machines/order', { machineIds })
        } catch (error) {
          await refresh()
          throw error
        }
      })
      machineOrderQueueRef.current = task.catch(() => undefined)
      return task
    },
    [refresh],
  )
  const opRunning = hasRunningOperation(shell.operations)
  const opError = shell.operation?.state === 'error'

  if (view === undefined) {
    return (
      <div className="drw-root">
        <div className="drw-header">
          <div>
            <div className="drw-title">{t('app.title')}</div>
            <div className="drw-subtitle">{t('app.loading')}</div>
          </div>
        </div>
        {loadError !== undefined && <div className="drw-errorbox">{loadError}</div>}
      </div>
    )
  }

  return (
    <div className="drw-root">
      <div className="drw-header">
        <div>
          <div className="drw-title">{t('app.title')}</div>
          <div className="drw-subtitle">{t('app.subtitle')}</div>
        </div>
        <div className="drw-card-actions">
          <button className="drw-btn" onClick={() => { void refresh() }}>
            {t('common.refresh')}
          </button>
        </div>
      </div>
      <div className="drw-tabs" role="tablist">
        <button
          className="drw-tab"
          data-active={tab === 'workspaces'}
          onClick={() => {
            setTab('workspaces')
            void refresh()
          }}
        >
          {t('tabs.workspaces', { count: view.machines.length })}
        </button>
        <button
          className="drw-tab"
          data-active={tab === 'plugins'}
          onClick={() => {
            setTab('plugins')
            void refresh()
          }}
        >
          {t('tabs.plugins', { count: view.localBundles.length })}
        </button>
        <button
          className="drw-tab"
          data-active={tab === 'logs'}
          onClick={() => setTab('logs')}
        >
          {t('tabs.logs')}
          {opRunning && (
            <span className="drw-badge" data-tone="warn" style={{ marginLeft: 6 }}>
              {t('tabs.running')}
            </span>
          )}
          {!opRunning && opError && (
            <span className="drw-badge" data-tone="danger" style={{ marginLeft: 6 }}>
              {t('tabs.hasError')}
            </span>
          )}
        </button>
        <button
          className="drw-tab"
          data-active={tab === 'settings'}
          onClick={() => setTab('settings')}
        >
          {t('tabs.settings')}
        </button>
      </div>
      <div className="drw-body">
      {loadError !== undefined && <div className="drw-errorbox">{loadError}</div>}
      {view.localBundlesError !== undefined && (
        <div className="drw-warnbox">{t('app.localBundlesFallback', { message: view.localBundlesError })}</div>
      )}

      {tab === 'logs' && <LogsView />}

      {tab === 'settings' && (
        <SettingsSection
          embedded
          onSaved={() => {
            void refresh()
          }}
        />
      )}

      {tab === 'workspaces' && (
        <WorkspacesView
          view={view}
          busyMachineIds={busyMachineIds}
          interruptibleMachineIds={interruptibleMachineIds}
          onRefresh={() => {
            void refresh()
          }}
          onConnect={onConnect}
          onAbortConnect={onAbortConnect}
          onDisconnect={onDisconnect}
          onStopRuntime={onStopRuntime}
          onOpen={onOpen}
          onAddMachine={async (input) => {
            await apiPost('/machines', input)
            await refresh()
          }}
          onRemoveMachine={async (machineId) => {
            await apiPost('/machines/remove', { id: machineId })
            await refresh()
          }}
          onSetMachineHidden={async (machineId, hidden) => {
            await apiPost('/machines/hidden', { machineId, hidden })
            await refresh()
          }}
          onReorderMachines={onReorderMachines}
          onSaveMachineConfig={onSaveMachineConfig}
          overlayMachineIds={shell.tabs.map((item) => item.machineId)}
          externalUrls={shell.externalUrls}
          onToast={shellToast}
        />
      )}

      {tab === 'plugins' && (
        <RemotePluginsView
          view={view}
          busyMachineIds={busyMachineIds}
          onRefresh={() => {
            void refresh()
          }}
          onConnect={onConnectFromPlugins}
          onApply={applyPlugins}
          onToast={shellToast}
        />
      )}
      </div>
    </div>
  )
}
