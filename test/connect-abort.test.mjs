import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTranslator } from '../lib/host/i18n.js'
import { OperationManager } from '../lib/host/operations.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { SshTransport } from '../lib/host/ssh/transport.js'

const en = createTranslator('en')

test('abort marks a running operation as ABORTED, triggers its signal and sticks', async () => {
  const ops = new OperationManager()
  let seenSignal
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const opId = ops.start(
    'connect',
    'Connect box',
    'm1',
    async (handle) => {
      seenSignal = handle.signal
      await gate
      return { ok: true }
    },
    en,
  )
  assert.equal(ops.findRunning('connect', 'm1'), opId)
  assert.equal(ops.findRunning('connect', 'm2'), undefined)
  assert.equal(ops.findRunning('apply', 'm1'), undefined)

  assert.equal(ops.abort(opId, 'Connection aborted'), true)
  assert.equal(seenSignal.aborted, true)
  const snapshot = ops.get(opId)
  assert.equal(snapshot.state, 'error')
  assert.equal(snapshot.error, 'Connection aborted')
  assert.equal(snapshot.errorCode, 'ABORTED')
  assert.equal(typeof snapshot.finishedAt, 'number')
  assert.equal(ops.findRunning('connect', 'm1'), undefined)
  assert.equal(ops.abort(opId, 'again'), false, 'aborting a settled operation is a no-op')
  assert.equal(ops.abort('missing-op', 'x'), false)

  // A runner that unwinds later must not overwrite the aborted snapshot.
  release()
  await new Promise((resolve) => setImmediate(resolve))
  const after = ops.get(opId)
  assert.equal(after.state, 'error')
  assert.equal(after.errorCode, 'ABORTED')
})

test('operation result recorded via setResult survives a failure', async () => {
  const ops = new OperationManager()
  const opId = ops.start(
    'apply',
    'Install plugins',
    'm1',
    async (handle) => {
      handle.setResult({ applied: ['a'], request: { plugins: [{ name: 'a' }, { name: 'b' }] } })
      const failure = new Error('build approval required')
      failure.code = 'BUILD_APPROVAL_REQUIRED'
      throw failure
    },
    en,
  )
  await new Promise((resolve) => setImmediate(resolve))
  const snapshot = ops.get(opId)
  assert.equal(snapshot.state, 'error')
  assert.equal(snapshot.errorCode, 'BUILD_APPROVAL_REQUIRED')
  assert.deepEqual(snapshot.result, {
    applied: ['a'],
    request: { plugins: [{ name: 'a' }, { name: 'b' }] },
  })
})

test('SshTransport.connect rejects promptly when the abort signal fires', async () => {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.on('close', () => sockets.delete(socket))
    // Accept and stay silent so the SSH handshake never finishes.
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const controller = new AbortController()
  const pending = SshTransport.connect(
    { host: '127.0.0.1', port, user: 'nobody' },
    { knownHosts: {}, timeoutMs: 30000, signal: controller.signal, t: en },
  )
  setTimeout(() => controller.abort(), 30)
  const startedAt = Date.now()
  try {
    await assert.rejects(pending, /aborted/i)
    assert.ok(Date.now() - startedAt < 5000, 'abort should reject without waiting for the SSH timeout')
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('SshTransport.connect rejects immediately when the signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    SshTransport.connect(
      { host: '127.0.0.1', port: 1, user: 'nobody' },
      { knownHosts: {}, signal: controller.signal, t: en },
    ),
    /aborted/i,
  )
})

test('abortConnect rejects unknown machines and returns false when no connect is running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-abort-'))
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const ctx = {
      get: (name) =>
        name === 'profileContext'
          ? { dir: join(root, 'profile'), home: join(root, 'home'), installAnchor: '' }
          : undefined,
    }
    const service = new RemoteWorkspaceService(ctx)
    assert.throws(() => service.abortConnect('missing', en), /Machine not found/)
    const created = service.addManualMachine({ host: '10.0.0.9', port: 22, user: 'alice' }, en)
    assert.equal(created.credentialMode, 'local-proxy', 'local-proxy is the default credential source')
    assert.equal(service.abortConnect(created.id, en), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
