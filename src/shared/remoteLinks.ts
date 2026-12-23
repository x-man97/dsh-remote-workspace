export type RemoteWindowOpenAction =
  | { kind: 'navigate'; url: string }
  | { kind: 'external'; url: string }

/**
 * Decide how to handle a URL that a remote page asked to open in a new window.
 *
 * The desktop shell forwards `window.open` / `target="_blank"` from a leased remote webview
 * instead of opening an Electron window itself. Same-origin destinations must stay in the
 * remote webview (its partition holds the tunnel session cookies); anything else is opened
 * in the local system browser. Only safe absolute HTTP(S) URLs are accepted.
 */
export function resolveRemoteWindowOpen(
  tabUrl: string,
  requestedUrl: string,
): RemoteWindowOpenAction | undefined {
  let requested: URL
  try {
    requested = new URL(requestedUrl)
  } catch {
    return undefined
  }
  if (requested.protocol !== 'http:' && requested.protocol !== 'https:') return undefined
  if (requested.username !== '' || requested.password !== '') return undefined
  try {
    if (requested.origin === new URL(tabUrl).origin) {
      return { kind: 'navigate', url: requested.href }
    }
  } catch {
    // An unparseable tab URL can still open safe external destinations.
  }
  return { kind: 'external', url: requested.href }
}

export interface RemoteWindowOpenBridge {
  onOpenRequested?: (lease: string, listener: (url: string) => void) => unknown
}

export interface RemoteWindowOpenHandlers {
  navigate: (url: string) => void
  openExternal: (url: string) => void
}

/**
 * Subscribe to `window.open` requests forwarded from the desktop shell for one remote webview
 * lease. Returns an idempotent unsubscribe function; without a lease (browser tabs) or bridge
 * (older desktop shell) it is a no-op.
 */
export function subscribeRemoteWindowOpen(
  bridge: RemoteWindowOpenBridge | undefined,
  lease: string | undefined,
  tabUrl: string,
  handlers: RemoteWindowOpenHandlers,
): () => void {
  if (lease === undefined || typeof bridge?.onOpenRequested !== 'function') return () => undefined
  const cleanup = bridge.onOpenRequested(lease, (url) => {
    const action = resolveRemoteWindowOpen(tabUrl, url)
    if (action === undefined) return
    if (action.kind === 'navigate') handlers.navigate(action.url)
    else handlers.openExternal(action.url)
  })
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    if (typeof cleanup === 'function') cleanup()
  }
}
