import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveRemoteWindowOpen, subscribeRemoteWindowOpen } from '../lib/shared/remoteLinks.js'

const TAB_URL = 'http://127.0.0.1:54321/'

function fakeBridge() {
  const listeners = new Map()
  const state = { unsubscribed: 0, leases: [] }
  return {
    state,
    onOpenRequested(lease, listener) {
      state.leases.push(lease)
      const callbacks = listeners.get(lease) ?? new Set()
      listeners.set(lease, callbacks)
      callbacks.add(listener)
      return () => {
        state.unsubscribed += 1
        callbacks.delete(listener)
      }
    },
    emit(lease, url) {
      for (const listener of [...(listeners.get(lease) ?? [])]) listener(url)
    },
  }
}

test('remote window open sends cross-origin web links to the system browser', () => {
  assert.deepEqual(resolveRemoteWindowOpen(TAB_URL, 'https://example.com/docs?a=1#intro'), {
    kind: 'external',
    url: 'https://example.com/docs?a=1#intro',
  })
  // Same host, different tunnel port: still a different origin.
  assert.deepEqual(resolveRemoteWindowOpen(TAB_URL, 'http://127.0.0.1:54322/plugin'), {
    kind: 'external',
    url: 'http://127.0.0.1:54322/plugin',
  })
  // A different scheme is a different origin.
  assert.deepEqual(resolveRemoteWindowOpen('https://127.0.0.1:54321/', 'http://127.0.0.1:54321/'), {
    kind: 'external',
    url: 'http://127.0.0.1:54321/',
  })
  // Even when the current tab URL cannot be parsed, a safe external URL is still usable.
  assert.deepEqual(resolveRemoteWindowOpen('about:blank', 'https://example.com/'), {
    kind: 'external',
    url: 'https://example.com/',
  })
})

test('remote window open keeps same-origin links inside the remote webview', () => {
  assert.deepEqual(
    resolveRemoteWindowOpen('http://127.0.0.1:54321/?token=launch#chat', 'http://127.0.0.1:54321/sidebar/file?path=a.md'),
    { kind: 'navigate', url: 'http://127.0.0.1:54321/sidebar/file?path=a.md' },
  )
  assert.deepEqual(resolveRemoteWindowOpen(TAB_URL, 'http://127.0.0.1:54321'), {
    kind: 'navigate',
    url: 'http://127.0.0.1:54321/',
  })
})

test('remote window open rejects non-web, credentialed and malformed URLs', () => {
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'file:///C:/Windows/win.ini',
    'mailto:someone@example.com',
    'blob:http://127.0.0.1:54321/id',
    'https://user:secret@example.com/',
    'https://user@example.com/',
    'not a url',
    '',
  ]) {
    assert.equal(resolveRemoteWindowOpen(TAB_URL, url), undefined, url)
  }
})

test('remote window open subscription routes requests for its lease and cleans up', () => {
  const bridge = fakeBridge()
  const navigated = []
  const external = []
  const stop = subscribeRemoteWindowOpen(bridge, 'lease-1', TAB_URL, {
    navigate: (url) => navigated.push(url),
    openExternal: (url) => external.push(url),
  })
  assert.deepEqual(bridge.state.leases, ['lease-1'])

  bridge.emit('lease-1', 'https://example.com/a')
  bridge.emit('lease-1', 'http://127.0.0.1:54321/file?path=a.md')
  bridge.emit('lease-1', 'javascript:alert(1)')
  bridge.emit('lease-2', 'https://example.com/other')
  assert.deepEqual(external, ['https://example.com/a'])
  assert.deepEqual(navigated, ['http://127.0.0.1:54321/file?path=a.md'])

  stop()
  stop()
  assert.equal(bridge.state.unsubscribed, 1)
  bridge.emit('lease-1', 'https://example.com/after')
  assert.deepEqual(external, ['https://example.com/a'])
})

test('remote window open subscription is a no-op without a lease or desktop bridge', () => {
  const bridge = fakeBridge()
  const handlers = { navigate() {}, openExternal() {} }
  assert.equal(typeof subscribeRemoteWindowOpen(bridge, undefined, TAB_URL, handlers), 'function')
  assert.deepEqual(bridge.state.leases, [])
  assert.equal(typeof subscribeRemoteWindowOpen(undefined, 'lease-1', TAB_URL, handlers), 'function')
  assert.equal(typeof subscribeRemoteWindowOpen({}, 'lease-1', TAB_URL, handlers), 'function')
})
