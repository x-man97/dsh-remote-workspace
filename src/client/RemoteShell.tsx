import { useEffect, useSyncExternalStore, type ReactElement } from 'react'

import { RemoteWindow } from './RemoteWindow'
import {
  closeTabKeepingConnection,
  disconnectTab,
  getShellState,
  reloadTab,
  selectLocalTab,
  selectShellTab,
  setTabStatus,
  startUiEventStream,
  stopRuntimeForTab,
  subscribeShell,
} from './shell'

/**
 * Root-scoped shell rendered in `shell.overlay`, so the remote tab bar and webviews stay mounted
 * while the local main panel switches to other pages (conversation, plugins, settings…).
 * Operation steps/logs live in the panel's "操作日志" tab instead of a floating panel.
 */
export function RemoteShell(): ReactElement {
  const shell = useSyncExternalStore(subscribeShell, getShellState)
  useEffect(() => startUiEventStream(), [])
  return (
    <>
      <RemoteWindow
        tabs={shell.tabs}
        activeTabId={shell.activeTabId}
        visible={shell.overlayVisible}
        statuses={shell.statuses}
        reloadKeys={shell.reloadKeys}
        onSelect={selectShellTab}
        onSelectLocal={selectLocalTab}
        onCloseTab={(tabId) => {
          void closeTabKeepingConnection(tabId)
        }}
        onDisconnect={(tab) => {
          void disconnectTab(tab)
        }}
        onStopRuntime={(tab) => {
          void stopRuntimeForTab(tab)
        }}
        onReload={(tab) => reloadTab(tab.machineId)}
        onStatus={setTabStatus}
      />
      {shell.toast !== undefined && <div className="drw-toast">{shell.toast}</div>}
    </>
  )
}
