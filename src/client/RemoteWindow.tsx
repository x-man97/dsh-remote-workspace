import { createElement, useEffect, useLayoutEffect, useRef, type ReactElement } from 'react'

import { subscribeRemoteWindowOpen } from '../shared/remoteLinks'
import { t, useI18n } from './i18n'
import { GuestBridge } from './remoteBridge'
import { desktopBrowserBridge, shellToast } from './shell'

export interface RemoteTab {
  id: string
  machineId: string
  machineName: string
  title: string
  url: string
  lease?: string
  partition?: string
}

export interface TabStatus {
  state: 'loading' | 'ready' | 'error'
  detail?: string
}

interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  reload(): void
  getURL(): string
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
}

const READY_PROBE =
  '(document.getElementById("root")?.childElementCount ?? 0) || (document.getElementById("app")?.childElementCount ?? 0)'

/**
 * Right edge (px) of the controls DSH itself pins to the Windows caption strip: the sidebar
 * toggle, the collapsed-mode New Session button and the preload's "Application / Edit" menubar.
 * They sit above the overlay layer, so the remote tab bar starts after this width on its left.
 */
function measureWindowsCaptionLead(): number {
  const root = document.documentElement
  if (!root.hasAttribute('data-windows-titlebar')) return 0
  let right = 0
  const consider = (el: Element | null): boolean => {
    if (el === null) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    right = Math.max(right, rect.right)
    return true
  }
  consider(document.querySelector('[data-sidebar-toggle]'))
  const menuVisible = consider(document.querySelector('[data-windows-menu]'))
  if (!menuVisible && document.querySelector('[data-sidebar-collapsed]') !== null) {
    // Fullscreen hides the caption menubar, but the collapsed sidebar's fixed New Session button stays.
    right = Math.max(right, 84)
  }
  return right > 0 ? Math.ceil(right) + 8 : 12
}

function RemoteWebview(props: {
  tab: RemoteTab
  active: boolean
  visible: boolean
  statusState?: TabStatus['state']
  reloadKey: number
  onStatus: (tabId: string, status: TabStatus) => void
}): ReactElement {
  const ref = useRef<WebviewElement | null>(null)
  const statusRef = useRef(props.onStatus)
  statusRef.current = props.onStatus
  const domReadyRef = useRef(false)
  const probeControlRef = useRef<{ start: () => void; stop: () => void } | undefined>(undefined)
  const pendingReloadRef = useRef(false)
  const visibleRef = useRef(props.visible)
  visibleRef.current = props.visible

  const reloadNow = (): void => {
    const el = ref.current
    if (el === null) return
    probeControlRef.current?.stop()
    statusRef.current(props.tab.id, { state: 'loading' })
    try {
      el.reload()
    } catch (error) {
      statusRef.current(props.tab.id, {
        state: 'error',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  useEffect(() => {
    const el = ref.current
    if (el === null || props.tab.lease === undefined) return
    let disposed = false
    let started = false
    let probeTimer: number | undefined
    let failCount = 0
    const allowedOrigin = (() => {
      try {
        return new URL(props.tab.url).origin
      } catch {
        return undefined
      }
    })()
    const isTrustedPage = (): boolean => {
      if (allowedOrigin === undefined) return false
      try {
        return new URL(el.getURL()).origin === allowedOrigin
      } catch {
        return false
      }
    }
    const uploadBridge =
      document.documentElement.dataset.platform === 'win32' ||
      document.documentElement.hasAttribute('data-windows-titlebar') ||
      /^Win/i.test(navigator.platform || '') ||
      /Windows/i.test(navigator.userAgent || '')
    const bridge = new GuestBridge(el, shellToast, isTrustedPage, uploadBridge)
    const onConsole = (...args: unknown[]): void => {
      bridge.handleConsole(args)
    }
    el.addEventListener('console-message', onConsole as EventListener)
    // The desktop shell forwards window.open / target=_blank from a leased remote webview
    // here (it always denies the native Electron window). Nothing used to subscribe, so
    // clicking a Markdown link that opens a new window silently did nothing.
    const browserBridge = desktopBrowserBridge()
    const notifyLinkError = (error: unknown): void => {
      if (disposed) return
      shellToast(
        t('remoteWindow.linkOpenFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
    const stopOpenRequested = subscribeRemoteWindowOpen(browserBridge, props.tab.lease, props.tab.url, {
      navigate: (url) => {
        el.loadURL(url).catch(notifyLinkError)
      },
      openExternal: (url) => {
        try {
          // The local main window's window-open handler hands HTTP(S) URLs to the system browser.
          window.open(url, '_blank', 'noopener')
        } catch (error) {
          notifyLinkError(error)
        }
      },
    })
    const stopProbe = (): void => {
      if (probeTimer !== undefined) {
        window.clearInterval(probeTimer)
        probeTimer = undefined
      }
    }
    const startProbe = (): void => {
      stopProbe()
      let tries = 0
      const timedOut = (): void => {
        stopProbe()
        statusRef.current(props.tab.id, { state: 'error', detail: t('remoteWindow.renderTimeout') })
      }
      probeTimer = window.setInterval(() => {
        if (disposed) {
          stopProbe()
          return
        }
        if (!visibleRef.current) return
        tries += 1
        void el
          .executeJavaScript(READY_PROBE, false)
          .then((value) => {
            if (disposed) return
            if (typeof value === 'number' && value > 0) {
              stopProbe()
              statusRef.current(props.tab.id, { state: 'ready' })
            } else if (tries >= 40) {
              timedOut()
            }
          })
          .catch(() => {
            if (tries >= 40) timedOut()
          })
      }, 700)
    }
    const probeControl = { start: startProbe, stop: stopProbe }
    probeControlRef.current = probeControl
    const load = (): void => {
      if (disposed || started) return
      started = true
      statusRef.current(props.tab.id, { state: 'loading' })
      el.loadURL(props.tab.url)
        .then(() => {
          if (!disposed) startProbe()
        })
        .catch((error: unknown) => {
          if (disposed) return
          statusRef.current(props.tab.id, {
            state: 'error',
            detail: error instanceof Error ? error.message : String(error),
          })
        })
    }
    const onDomReady = (): void => {
      domReadyRef.current = true
      bridge.reset()
      bridge.inject()
      if (!started) load()
      else startProbe()
    }
    const onFail = (event: { isMainFrame?: boolean; errorDescription?: string; errorCode?: number }): void => {
      if (event?.isMainFrame === false) return
      stopProbe()
      failCount += 1
      if (failCount > 3) return
      statusRef.current(props.tab.id, {
        state: 'error',
        detail: event?.errorDescription ?? t('remoteWindow.loadFailedCode', { code: String(event?.errorCode ?? '') }),
      })
    }
    el.addEventListener('dom-ready', onDomReady)
    el.addEventListener('did-fail-load', onFail as EventListener)
    // Re-opened tab targeting a new URL after the initial dom-ready already fired.
    if (domReadyRef.current) load()
    return () => {
      disposed = true
      stopProbe()
      if (probeControlRef.current === probeControl) probeControlRef.current = undefined
      el.removeEventListener('dom-ready', onDomReady)
      el.removeEventListener('did-fail-load', onFail as EventListener)
      el.removeEventListener('console-message', onConsole as EventListener)
      stopOpenRequested()
      bridge.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.tab.id, props.tab.lease, props.tab.url])

  const lastReload = useRef(props.reloadKey)
  useEffect(() => {
    if (props.reloadKey === lastReload.current) return
    lastReload.current = props.reloadKey
    if (!props.visible) {
      // Reloading a hidden webview is unreliable; defer it until the tab is visible again.
      pendingReloadRef.current = true
      return
    }
    reloadNow()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.reloadKey, props.tab.id])

  const wasVisibleRef = useRef(props.visible)
  useEffect(() => {
    const becameVisible = props.visible && !wasVisibleRef.current
    wasVisibleRef.current = props.visible
    if (!props.visible) {
      probeControlRef.current?.stop()
      return
    }
    if (pendingReloadRef.current) {
      pendingReloadRef.current = false
      reloadNow()
      return
    }
    if (becameVisible && props.statusState === 'loading') {
      // A hidden tab may have finished loading without its probe completing.
      probeControlRef.current?.start()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.visible, props.statusState])

  return createElement('webview' as unknown as string, {
    ref,
    key: props.tab.id,
    class: 'drw-webview',
    style: {
      display: props.active ? 'flex' : 'none',
      flex: 1,
      width: '100%',
      height: '100%',
      border: 'none',
      background: '#0e1116',
    },
    name: props.tab.lease ?? '',
    partition: props.tab.partition ?? '',
    allowpopups: '',
    src: props.tab.lease === undefined ? 'about:blank' : `about:blank#${props.tab.lease}`,
  })
}

export function RemoteWindow(props: {
  tabs: RemoteTab[]
  activeTabId: string | null
  visible: boolean
  statuses: Record<string, TabStatus>
  reloadKeys: Record<string, number>
  onSelect: (tabId: string) => void
  onSelectLocal: () => void
  onCloseTab: (tabId: string) => void
  onDisconnect: (tab: RemoteTab) => void
  onStopRuntime: (tab: RemoteTab) => void
  onReload: (tab: RemoteTab) => void
  onStatus: (tabId: string, status: TabStatus) => void
}): ReactElement | null {
  const t = useI18n()
  const hasTabs = props.tabs.length > 0
  useEffect(() => {
    document.body.classList.toggle('drw-has-shell', hasTabs)
    document.body.classList.toggle('drw-overlay-open', hasTabs && props.visible)
  }, [hasTabs, props.visible])
  // Windows desktop: keep the tab bar clear of the DSH caption controls that share the top strip.
  useLayoutEffect(() => {
    if (!hasTabs) return
    const root = document.documentElement
    if (!root.hasAttribute('data-windows-titlebar')) return
    let raf = 0
    let menuEl: HTMLElement | null = null
    let menuResize: ResizeObserver | undefined
    const apply = (): void => {
      raf = 0
      root.style.setProperty('--drw-shell-lead', `${measureWindowsCaptionLead()}px`)
    }
    const schedule = (): void => {
      if (raf === 0) raf = window.requestAnimationFrame(apply)
    }
    const watchMenu = (): void => {
      const menu = document.querySelector<HTMLElement>('[data-windows-menu]')
      if (menu === menuEl) return
      menuResize?.disconnect()
      menuEl = menu
      if (menu !== null && typeof ResizeObserver === 'function') {
        menuResize = new ResizeObserver(schedule)
        menuResize.observe(menu)
      }
      schedule()
    }
    apply()
    watchMenu()
    // Locale switches resize the menubar (ResizeObserver); back it with a late re-measure for slow mounts.
    const settle = window.setTimeout(schedule, 500)
    // The menubar host is appended to <body> by the desktop preload.
    const menuObserver = new MutationObserver(() => {
      watchMenu()
      schedule()
    })
    menuObserver.observe(document.body, { childList: true })
    // Sidebar collapse moves the menubar and swaps which fixed buttons share the strip.
    const collapseObserver = new MutationObserver(schedule)
    collapseObserver.observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-sidebar-collapsed'],
    })
    const rootObserver = new MutationObserver(schedule)
    rootObserver.observe(root, { attributes: true, attributeFilter: ['data-fullscreen', 'data-windows-titlebar'] })
    window.addEventListener('resize', schedule)
    return () => {
      window.clearTimeout(settle)
      if (raf !== 0) window.cancelAnimationFrame(raf)
      menuResize?.disconnect()
      menuObserver.disconnect()
      collapseObserver.disconnect()
      rootObserver.disconnect()
      window.removeEventListener('resize', schedule)
      root.style.removeProperty('--drw-shell-lead')
    }
  }, [hasTabs])
  useEffect(
    () => () => {
      document.body.classList.remove('drw-has-shell', 'drw-overlay-open')
    },
    [],
  )
  if (!hasTabs) return null
  const active = props.tabs.find((tab) => tab.id === props.activeTabId) ?? props.tabs[0]!
  const activeStatus = props.statuses[active.id]
  const remoteShown = props.visible
  return (
    <>
      <div className="drw-shell-bar">
        <div className="drw-shell-tabs">
          <div
            className="drw-shell-tab"
            data-active={!remoteShown}
            role="button"
            tabIndex={0}
            title={t('remoteWindow.localTabTitle')}
            onClick={props.onSelectLocal}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') props.onSelectLocal()
            }}
          >
            <span>{t('remoteWindow.localTab')}</span>
          </div>
          {props.tabs.map((tab) => (
            <div
              key={tab.id}
              className="drw-shell-tab"
              data-active={remoteShown && tab.id === active.id}
              role="button"
              tabIndex={0}
              title={`${tab.title} · ${tab.machineName}`}
              onClick={() => props.onSelect(tab.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') props.onSelect(tab.id)
              }}
            >
              <span
                className="drw-dot"
                data-state={
                  props.statuses[tab.id]?.state === 'ready'
                    ? 'connected'
                    : props.statuses[tab.id]?.state === 'error'
                      ? 'failed'
                      : 'starting'
                }
              />
              <span>{tab.title}</span>
              <button
                className="drw-shell-tab-x"
                title={t('remoteWindow.closeTabTitle')}
                onClick={(event) => {
                  event.stopPropagation()
                  props.onCloseTab(tab.id)
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        {remoteShown && (
          <div className="drw-shell-actions">
            <button className="drw-shell-btn" onClick={() => props.onReload(active)} title={t('remoteWindow.reloadTitle')}>
              {t('common.refresh')}
            </button>
            <button className="drw-shell-btn" onClick={() => props.onDisconnect(active)}>
              {t('common.disconnect')}
            </button>
            <button className="drw-shell-btn drw-shell-btn-danger" onClick={() => props.onStopRuntime(active)}>
              {t('common.stopRuntime')}
            </button>
          </div>
        )}
      </div>
      <div className="drw-overlay-body" style={{ display: remoteShown ? 'flex' : 'none' }}>
        {props.tabs.map((tab) => (
          <div className="drw-overlay-view" key={tab.id} style={{ display: tab.id === active.id ? 'flex' : 'none' }}>
            <RemoteWebview
              tab={tab}
              active={tab.id === active.id}
              visible={remoteShown && tab.id === active.id}
              statusState={props.statuses[tab.id]?.state}
              reloadKey={props.reloadKeys[tab.machineId] ?? 0}
              onStatus={props.onStatus}
            />
          </div>
        ))}
        {activeStatus?.state === 'loading' && (
          <div className="drw-overlay-status">
            <div>{t('remoteWindow.loading')}</div>
            <div className="drw-hint">{t('remoteWindow.loadingHint')}</div>
          </div>
        )}
        {activeStatus?.state === 'error' && (
          <div className="drw-overlay-status" style={{ pointerEvents: 'auto' }}>
            <div>{t('remoteWindow.loadError', { detail: activeStatus.detail ?? t('common.unknownError') })}</div>
            <button className="drw-shell-btn" onClick={() => props.onReload(active)}>
              {t('remoteWindow.retry')}
            </button>
          </div>
        )}
      </div>
    </>
  )
}
