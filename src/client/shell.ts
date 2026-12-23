import type {
  ApiResult,
  ApplyRequest,
  MachineInfo,
  MachineStatus,
  OperationSnapshot,
  OpenWindowResult,
  UiEvent,
  UiEventsResponse,
  UiOpenRemotePayload,
  WindowMode,
} from '../shared/types'
import { ROUTE_PREFIX } from '../shared/types'
import { apiGet, apiPost } from './api'
import { t } from './i18n'
import type { RemoteTab, TabStatus } from './RemoteWindow'

export type PanelTab = 'workspaces' | 'plugins' | 'logs' | 'settings'

export interface ShellState {
  panelTab: PanelTab
  tabs: RemoteTab[]
  activeTabId: string | null
  overlayVisible: boolean
  statuses: Record<string, TabStatus>
  reloadKeys: Record<string, number>
  externalUrls: Record<string, string>
  operation: OperationSnapshot | undefined
  operations: OperationSnapshot[]
  lastApply: { machineId: string; body: ApplyRequest } | undefined
  /** Original BUILD_APPROVAL_REQUIRED operations that were already retried (their button stays disabled). */
  approvalRetried: Record<string, boolean>
  toast: string | undefined
  refreshTick: number
}

let state: ShellState = {
  panelTab: 'workspaces',
  tabs: [],
  activeTabId: null,
  overlayVisible: false,
  statuses: {},
  reloadKeys: {},
  externalUrls: {},
  operation: undefined,
  operations: [],
  lastApply: undefined,
  approvalRetried: {},
  toast: undefined,
  refreshTick: 0,
}

const listeners = new Set<() => void>()

export function subscribeShell(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getShellState(): ShellState {
  return state
}

function patch(next: Partial<ShellState>): void {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

function patchWith(update: (current: ShellState) => Partial<ShellState>): void {
  patch(update(state))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface DesktopBrowserBridge {
  acquire?: (workspace: string) => Promise<{ lease?: string; partition?: string }>
  release?: (lease: string) => Promise<unknown>
  onOpenRequested?: (lease: string, listener: (url: string) => void) => unknown
}

export function desktopBrowserBridge(): DesktopBrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const bridge = (window as unknown as { dshDesktop?: { browser?: unknown } }).dshDesktop?.browser
  return bridge !== null && typeof bridge === 'object' ? (bridge as never) : undefined
}

// ── toast ───────────────────────────────────────────────────────────────

let toastTimer: number | undefined

export function shellToast(message: string): void {
  patch({ toast: message })
  if (toastTimer !== undefined) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    patch({ toast: undefined })
  }, 4200)
}

// ── operations ──────────────────────────────────────────────────────────

function withOperation(current: ShellState, snap: OperationSnapshot): OperationSnapshot[] {
  const index = current.operations.findIndex((item) => item.opId === snap.opId)
  const operations =
    index === -1
      ? [snap, ...current.operations]
      : current.operations.map((item) => (item.opId === snap.opId ? snap : item))
  return operations.slice(0, 30)
}

function upsertOperation(snap: OperationSnapshot): void {
  patchWith((current) => ({
    operation: snap,
    operations: withOperation(current, snap),
  }))
}

function finishOperation(snap: OperationSnapshot): void {
  patchWith((current) => {
    const next: Partial<ShellState> = {
      operation: snap,
      operations: withOperation(current, snap),
      refreshTick: current.refreshTick + 1,
    }
    if (snap.kind === 'apply' && snap.machineId !== undefined && snap.state === 'done') {
      next.reloadKeys = {
        ...current.reloadKeys,
        [snap.machineId]: (current.reloadKeys[snap.machineId] ?? 0) + 1,
      }
    }
    return next
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function watchOperation(opId: string): Promise<void> {
  try {
    for (;;) {
      const snap = await apiGet<OperationSnapshot>(`/operation?opId=${encodeURIComponent(opId)}`)
      if (snap.state !== 'running') {
        finishOperation(snap)
        return
      }
      upsertOperation(snap)
      await sleep(900)
    }
  } catch (error) {
    shellToast(t('shell.watchFailed', { message: messageOf(error) }))
  }
}

export async function waitForOperation(opId: string): Promise<OperationSnapshot> {
  for (let i = 0; i < 2400; i += 1) {
    const snap = await apiGet<OperationSnapshot>(`/operation?opId=${encodeURIComponent(opId)}`)
    if (snap.state !== 'running') {
      finishOperation(snap)
      return snap
    }
    upsertOperation(snap)
    await sleep(900)
  }
  throw new Error(t('shell.waitTimeout'))
}

/** Delete one finished operation log entry; running operations are kept. */
export function removeOperation(opId: string): void {
  patchWith((current) => {
    const target = current.operations.find((item) => item.opId === opId)
    if (target === undefined || target.state === 'running') return {}
    const operations = current.operations.filter((item) => item.opId !== opId)
    const approvalRetried = { ...current.approvalRetried }
    delete approvalRetried[opId]
    return {
      operations,
      operation: current.operation?.opId === opId ? operations[0] : current.operation,
      approvalRetried,
    }
  })
}

/** Delete all finished operation log entries; running operations are kept. */
export function clearFinishedOperations(): void {
  patchWith((current) => {
    const removed = current.operations.filter((item) => item.state !== 'running')
    if (removed.length === 0) return {}
    const removedIds = new Set(removed.map((item) => item.opId))
    const operations = current.operations.filter((item) => item.state === 'running')
    const approvalRetried = Object.fromEntries(
      Object.entries(current.approvalRetried).filter(([opId]) => !removedIds.has(opId)),
    )
    const operation =
      current.operation !== undefined && removedIds.has(current.operation.opId)
        ? operations[0]
        : current.operation
    return { operations, operation, approvalRetried }
  })
}


export async function connectMachine(machineId: string, wait: boolean): Promise<OperationSnapshot | undefined> {
  const { opId } = await apiPost<{ opId: string }>('/connect', { machineId })
  if (wait) return waitForOperation(opId)
  void watchOperation(opId)
  return undefined
}

export function connectMachineInBackground(
  machineId: string,
  onDone?: (snap: OperationSnapshot) => void,
): void {
  void connectMachine(machineId, true)
    .then((snap) => {
      if (snap !== undefined) onDone?.(snap)
    })
    .catch((error: unknown) => shellToast(t('shell.connectFailed', { message: messageOf(error) })))
}

export function stopMachineRuntime(machineId: string): void {
  void apiPost<{ opId: string }>('/runtime/stop', { machineId })
    .then(({ opId }) => watchOperation(opId))
    .catch((error: unknown) => shellToast(messageOf(error)))
}

export async function applyPlugins(machineId: string, body: ApplyRequest): Promise<void> {
  patch({ lastApply: { machineId, body } })
  const { opId } = await apiPost<{ opId: string }>('/plugins/apply', { machineId, ...body })
  void watchOperation(opId)
}

interface ApprovalRetrySource {
  applied: Set<string>
  request?: ApplyRequest
}

/** Extract which plugins already succeeded and the original request from a failed apply snapshot. */
function approvalRetrySource(snapshot: OperationSnapshot): ApprovalRetrySource {
  const applied = new Set<string>()
  let request: ApplyRequest | undefined
  const raw = snapshot.result
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    const appliedRaw = (raw as { applied?: unknown }).applied
    if (Array.isArray(appliedRaw)) {
      for (const item of appliedRaw) if (typeof item === 'string' && item !== '') applied.add(item)
    }
    const requestRaw = (raw as { request?: unknown }).request
    if (requestRaw !== null && typeof requestRaw === 'object') {
      const candidate = requestRaw as { plugins?: unknown; conflictPolicy?: unknown }
      if (Array.isArray(candidate.plugins)) {
        request = {
          plugins: candidate.plugins as ApplyRequest['plugins'],
          conflictPolicy: candidate.conflictPolicy === 'overwriteRemote' ? 'overwriteRemote' : 'keepRemote',
        }
      }
    }
  }
  return { applied, ...(request === undefined ? {} : { request }) }
}

let retryApprovePending = false

/**
 * Retry a BUILD_APPROVAL_REQUIRED apply with build scripts approved, keeping only the plugins that
 * did not succeed in the original operation. The original operation is marked as retried so the
 * button cannot fire again; returns the new operation id so the log view can jump to it.
 */
export async function retryApproveBuilds(opId: string): Promise<string | undefined> {
  if (retryApprovePending) return undefined
  if (state.approvalRetried[opId] === true) return undefined
  const snapshot = state.operations.find((item) => item.opId === opId)
  if (snapshot === undefined || snapshot.state !== 'error' || snapshot.errorCode !== 'BUILD_APPROVAL_REQUIRED') {
    return undefined
  }
  const machineId = snapshot.machineId ?? state.lastApply?.machineId
  if (machineId === undefined) return undefined
  const source = approvalRetrySource(snapshot)
  const base = source.request ?? (state.lastApply?.machineId === machineId ? state.lastApply.body : undefined)
  if (base === undefined) return undefined
  const plugins = base.plugins.filter((selection) => !source.applied.has(selection.name))
  if (plugins.length === 0) {
    shellToast(t('logs.retryNothing'))
    return undefined
  }
  const body: ApplyRequest = { plugins, conflictPolicy: base.conflictPolicy }
  retryApprovePending = true
  patchWith((s) => ({ approvalRetried: { ...s.approvalRetried, [opId]: true } }))
  try {
    const { opId: newOpId } = await apiPost<{ opId: string }>('/plugins/apply', {
      machineId,
      ...body,
      autoApproveBuilds: true,
    })
    patch({ lastApply: { machineId, body } })
    // Register the new operation before returning so selecting it never races the operations list.
    try {
      const snap = await apiGet<OperationSnapshot>(`/operation?opId=${encodeURIComponent(newOpId)}`)
      upsertOperation(snap)
    } catch {
      // watchOperation below will pick it up
    }
    void watchOperation(newOpId)
    return newOpId
  } catch (error) {
    patchWith((s) => {
      const approvalRetried = { ...s.approvalRetried }
      delete approvalRetried[opId]
      return { approvalRetried }
    })
    shellToast(messageOf(error))
    return undefined
  } finally {
    retryApprovePending = false
  }
}

// ── remote tabs & window ────────────────────────────────────────────────

export function setPanelTab(panelTab: PanelTab): void {
  if (state.panelTab === panelTab) return
  patch({ panelTab })
}

export function selectShellTab(tabId: string): void {
  patch({ activeTabId: tabId, overlayVisible: true })
}

export function selectLocalTab(): void {
  patch({ overlayVisible: false })
}

export function setTabStatus(tabId: string, status: TabStatus): void {
  const current = state.statuses[tabId]
  if (current?.state === status.state && current.detail === status.detail) return
  patchWith((s) => ({ statuses: { ...s.statuses, [tabId]: status } }))
}

export function reloadTab(machineId: string): void {
  patchWith((s) => ({ reloadKeys: { ...s.reloadKeys, [machineId]: (s.reloadKeys[machineId] ?? 0) + 1 } }))
}

export async function closeRemoteTab(tabId: string): Promise<void> {
  const tab = state.tabs.find((item) => item.id === tabId)
  if (tab === undefined) return
  const bridge = desktopBrowserBridge()
  if (tab.lease !== undefined && typeof bridge?.release === 'function') {
    try {
      await bridge.release(tab.lease)
    } catch {
      // ignore lease release failures
    }
  }
  const remaining = state.tabs.filter((item) => item.id !== tabId)
  const statuses = { ...state.statuses }
  delete statuses[tabId]
  patchWith((s) => ({
    tabs: remaining,
    statuses,
    activeTabId: s.activeTabId === tabId ? (remaining[0]?.id ?? null) : s.activeTabId,
    overlayVisible: remaining.length === 0 ? false : s.overlayVisible,
    refreshTick: s.refreshTick + 1,
  }))
}

/** Close every overlay tab (and browser-mode link) belonging to one machine. */
export async function closeRemoteTabsForMachine(machineId: string): Promise<void> {
  for (const tab of state.tabs.filter((item) => item.machineId === machineId)) {
    await closeRemoteTab(tab.id)
  }
  if (Object.prototype.hasOwnProperty.call(state.externalUrls, machineId)) {
    patchWith((current) => {
      const externalUrls = { ...current.externalUrls }
      delete externalUrls[machineId]
      return { externalUrls }
    })
  }
}

/** Close the machine's remote tab(s) only after the host confirms the tunnel has been disconnected. */
export async function disconnectMachine(machineId: string): Promise<void> {
  await apiPost('/disconnect', { machineId })
  await closeRemoteTabsForMachine(machineId)
}

/** The tab's × button: close only the view; keep the tunnel/connection alive so reopening is instant. */
export async function closeTabKeepingConnection(tabId: string): Promise<void> {
  const tab = state.tabs.find((item) => item.id === tabId)
  if (tab === undefined) return
  await closeRemoteTab(tabId)
  shellToast(t('shell.tabClosedKept', { title: tab.title }))
}

export async function disconnectTab(tab: RemoteTab): Promise<void> {
  try {
    await disconnectMachine(tab.machineId)
    shellToast(t('shell.tabClosed', { title: tab.title }))
  } catch (error) {
    shellToast(messageOf(error))
  }
}

export async function stopRuntimeForTab(tab: RemoteTab): Promise<void> {
  await closeRemoteTabsForMachine(tab.machineId)
  stopMachineRuntime(tab.machineId)
}

// ── host → local UI events (long poll) ───────────────────────────────────

let uiEventsRefs = 0
let uiEventsStopped = true
let uiEventsCursor = 0
let uiEventsAbort: AbortController | undefined

async function showOverlayRemoteUrl(machine: { id: string; name: string }, url: string): Promise<void> {
  const bridge = desktopBrowserBridge()
  const existing = state.tabs.find((item) => item.machineId === machine.id)
  if (existing !== undefined) {
    patchWith((s) => ({
      tabs: s.tabs.map((item) => (item.id === existing.id ? { ...item, url, title: machine.name } : item)),
      activeTabId: existing.id,
      overlayVisible: true,
      refreshTick: s.refreshTick + 1,
    }))
    return
  }
  const leaseResult = (await bridge?.acquire?.(`dsh-remote-workspace:${machine.id}`)) ?? {}
  const tabId = `rt-${machine.id}`
  const newTab: RemoteTab = {
    id: tabId,
    machineId: machine.id,
    machineName: machine.name,
    title: machine.name,
    url,
    ...(typeof leaseResult.lease === 'string' ? { lease: leaseResult.lease } : {}),
    ...(typeof leaseResult.partition === 'string' ? { partition: leaseResult.partition } : {}),
  }
  patchWith((s) => ({
    tabs: [...s.tabs.filter((item) => item.machineId !== machine.id), newTab],
    activeTabId: tabId,
    overlayVisible: true,
    refreshTick: s.refreshTick + 1,
  }))
}

async function handleOpenRemotePayload(payload: UiOpenRemotePayload): Promise<void> {
  const bridge = desktopBrowserBridge()
  const useOverlay =
    (payload.windowMode === 'auto' || payload.windowMode === 'overlay') &&
    bridge !== undefined &&
    typeof bridge.acquire === 'function'
  try {
    if (useOverlay) {
      await showOverlayRemoteUrl({ id: payload.machineId, name: payload.name }, payload.url)
      return
    }
    patchWith((s) => ({
      externalUrls: { ...s.externalUrls, [payload.machineId]: payload.url },
      refreshTick: s.refreshTick + 1,
    }))
    let opened: Window | null = null
    try {
      opened = window.open(payload.url, '_blank', 'noopener')
    } catch {
      opened = null
    }
    if (opened === null) shellToast(t('shell.popupBlocked'))
    else shellToast(t('shell.openedInBrowser'))
  } catch (error) {
    shellToast(t('shell.openFailed', { message: messageOf(error) }))
  }
}

async function pumpUiEvents(): Promise<void> {
  while (!uiEventsStopped) {
    const controller = new AbortController()
    uiEventsAbort = controller
    try {
      const response = await fetch(`${ROUTE_PREFIX}/ui-events?since=${uiEventsCursor}&wait=20000`, {
        method: 'GET',
        credentials: 'same-origin',
        signal: controller.signal,
      })
      if (!response.ok) {
        await sleep(1500)
        continue
      }
      const parsed = (await response.json()) as ApiResult<UiEventsResponse>
      if (!parsed.ok) {
        await sleep(1500)
        continue
      }
      if (parsed.value.cursor > uiEventsCursor) uiEventsCursor = parsed.value.cursor
      for (const event of parsed.value.events) {
        if (event.seq <= 0 || event.expiresAt <= Date.now()) continue
        if (event.type === 'open-remote') {
          await handleOpenRemotePayload(event.payload)
        } else if (event.type === 'close-remote') {
          await closeRemoteTabsForMachine(event.payload.machineId)
        }
      }
    } catch {
      if (uiEventsStopped) return
      await sleep(1500)
    }
  }
}

/** Start (ref-counted) the host event long poll; mount once from the root-scoped shell. */
export function startUiEventStream(): () => void {
  uiEventsRefs += 1
  if (uiEventsRefs === 1) {
    uiEventsStopped = false
    void pumpUiEvents()
  }
  return () => {
    uiEventsRefs = Math.max(0, uiEventsRefs - 1)
    if (uiEventsRefs === 0) {
      uiEventsStopped = true
      uiEventsAbort?.abort()
      uiEventsAbort = undefined
    }
  }
}

export async function openRemote(
  machine: MachineInfo & { status?: MachineStatus },
  windowMode: WindowMode,
): Promise<void> {
  const bridge = desktopBrowserBridge()
  const useOverlay = (windowMode === 'auto' || windowMode === 'overlay') && bridge !== undefined && typeof bridge.acquire === 'function'

  // Browser mode: reserve the new tab synchronously inside the click gesture so popup blockers
  // don't drop it while the connect/open requests run.
  let placeholder: Window | null = null
  if (!useOverlay) {
    try {
      placeholder = window.open('about:blank', '_blank')
      if (placeholder !== null) {
        placeholder.opener = null
        try {
          placeholder.document.title = t('shell.connectingTitle')
          const line = placeholder.document.createElement('p')
          line.setAttribute('style', 'font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:14px;color:#18202c;padding:24px')
          line.textContent = t('shell.connectingBody')
          placeholder.document.body.replaceChildren(line)
        } catch {
          // ignore placeholder document access failures
        }
      }
    } catch {
      placeholder = null
    }
  }

  try {
    if (machine.status?.state !== 'connected') {
      const snap = await connectMachine(machine.id, true)
      if (snap === undefined || snap.state !== 'done') {
        placeholder?.close()
        shellToast(t('shell.connectFailed', { message: snap?.error ?? t('common.unknownError') }))
        return
      }
    }
    const result = await apiPost<OpenWindowResult>('/open', { machineId: machine.id })
    if (!useOverlay) {
      patchWith((s) => ({
        externalUrls: { ...s.externalUrls, [machine.id]: result.url },
        refreshTick: s.refreshTick + 1,
      }))
      if (placeholder !== null && !placeholder.closed) {
        placeholder.location.href = result.url
      } else {
        const win = window.open(result.url, '_blank', 'noopener')
        if (win === null) shellToast(t('shell.popupBlocked'))
      }
      shellToast(t('shell.openedInBrowser'))
      return
    }
    const existing = state.tabs.find((item) => item.machineId === machine.id)
    if (existing !== undefined) {
      patchWith((s) => ({
        tabs: s.tabs.map((item) => (item.id === existing.id ? { ...item, url: result.url, title: machine.name } : item)),
        activeTabId: existing.id,
        overlayVisible: true,
        refreshTick: s.refreshTick + 1,
      }))
      return
    }
    await showOverlayRemoteUrl({ id: machine.id, name: machine.name }, result.url)
  } catch (error) {
    placeholder?.close()
    shellToast(t('shell.openFailed', { message: messageOf(error) }))
  }
}
