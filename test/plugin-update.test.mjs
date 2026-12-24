import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTranslator } from '../lib/host/i18n.js'
import { RemoteApiError } from '../lib/host/remote-api/client.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { makePaths } from './helpers.mjs'

async function waitForOperation(service, opId, t, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = service.getOperation(opId, t)
    if (snapshot.state !== 'running') return snapshot
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`operation ${opId} did not finish`)
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'drw-plugin-update-'))
  const profileDir = join(root, 'profile')
  const homeDir = join(root, 'home')
  await mkdir(join(profileDir, 'node_modules', 'demo-a'), { recursive: true })
  await mkdir(join(profileDir, 'node_modules', 'demo-b'), { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({
      dependencies: { 'demo-a': '^1.0.0', 'demo-b': '^1.0.0' },
      dsh: { profile: { bundles: ['demo-a', 'demo-b'] } },
    }),
  )
  await writeFile(
    join(profileDir, 'node_modules', 'demo-a', 'package.json'),
    JSON.stringify({ name: 'demo-a', version: '2.0.0', description: 'Demo A' }),
  )
  await writeFile(
    join(profileDir, 'node_modules', 'demo-b', 'package.json'),
    JSON.stringify({ name: 'demo-b', version: '3.0.0', description: 'Demo B' }),
  )
  const t = createTranslator('en')
  const ctx = {
    get: (name) =>
      name === 'profileContext' ? { dir: profileDir, home: homeDir, installAnchor: '' } : undefined,
  }
  const service = new RemoteWorkspaceService(ctx)
  const machine = service.addManualMachine({ name: 'Update Box', host: '127.0.0.1', port: 22, user: 'u' }, t)

  let remoteState = { 'demo-a': '1.0.0', 'demo-b': '1.0.0' }
  const calls = []
  const api = {
    async listBundles() {
      return Object.entries(remoteState).map(([name, version]) => ({
        name,
        version,
        installed: true,
        enabled: true,
        removable: true,
        availability: 'profile',
      }))
    },
    async inspect(spec) {
      calls.push({ type: 'inspect', spec })
      const name = spec.split('@')[0]
      return { status: 'accepted', kind: 'registry', bundle: true, name, registry: null }
    },
    async installBundle(spec, options) {
      calls.push({ type: 'install', spec, options })
      const [name, version] = spec.split('@')
      return { application: 'applied', changed: true, bundle: name, version }
    },
    async removeBundle(name) {
      calls.push({ type: 'remove', name })
      return { application: 'applied', changed: true, bundle: name }
    },
  }
  const transport = { kind: 'ssh', isClosed: false, end() {} }
  service.sessions.set(machine.id, {
    status: { machineId: machine.id, state: 'connected', updatedAt: Date.now() },
    transport,
    tunnel: {},
    run: {
      pid: 1,
      version: '0.3.0-rc.3',
      remotePort: 40000,
      localPort: 50000,
      launchUrl: 'http://127.0.0.1:40000/?token=t',
      token: 't',
      startedAt: '2026-12-18T00:00:00.000Z',
    },
    paths: makePaths('/remote/demo'),
    runtime: { version: '0.3.0-rc.3' },
    api,
  })
  return {
    root,
    service,
    t,
    machine,
    calls,
    api,
    setRemoteState(next) {
      remoteState = next
    },
  }
}

test('plan for update notes uninstall-then-install and requires a remote installation', async () => {
  const ctx = await setup()
  try {
    const resolved = await ctx.service.plan(
      ctx.machine.id,
      { conflictPolicy: 'keepRemote', plugins: [{ name: 'demo-a', action: 'update', syncConfig: false, syncData: false }] },
      ctx.t,
    )
    assert.equal(resolved.warnings.length, 0)
    const item = resolved.items[0]
    assert.equal(item.action, 'update')
    assert.equal(item.canInstall, true)
    assert.equal(item.localVersion, '2.0.0')
    assert.equal(item.remoteVersion, '1.0.0')
    assert.ok(item.notes.some((note) => note.includes('uninstalled first')))
    assert.ok(item.notes.some((note) => note.includes('demo-a@2.0.0')))

    ctx.setRemoteState({})
    const missing = await ctx.service.plan(
      ctx.machine.id,
      { conflictPolicy: 'keepRemote', plugins: [{ name: 'demo-a', action: 'update', syncConfig: false, syncData: false }] },
      ctx.t,
    )
    assert.equal(missing.items[0].canInstall, false)
    assert.ok(missing.items[0].notes.some((note) => note.includes('nothing to update')))
    assert.equal(missing.warnings.length, 1)
  } finally {
    await rm(ctx.root, { recursive: true, force: true })
  }
})

test('apply update skips uninstall when the old version is already gone (e.g. approval retry)', async () => {
  const ctx = await setup()
  try {
    ctx.setRemoteState({})
    const opId = ctx.service.apply(
      ctx.machine.id,
      {
        conflictPolicy: 'keepRemote',
        plugins: [{ name: 'demo-a', action: 'update', syncConfig: false, syncData: false }],
      },
      {},
      ctx.t,
    )
    const snapshot = await waitForOperation(ctx.service, opId, ctx.t)
    assert.equal(snapshot.state, 'done', snapshot.error)
    assert.equal(ctx.calls.some((call) => call.type === 'remove'), false)
    assert.ok(ctx.calls.some((call) => call.type === 'inspect' && call.spec === 'demo-a@2.0.0'))
    assert.ok(ctx.calls.some((call) => call.type === 'install' && call.spec === 'demo-a@2.0.0'))
  } finally {
    await rm(ctx.root, { recursive: true, force: true })
  }
})

test('apply update and batch update uninstall each remote plugin before installing', async () => {
  const ctx = await setup()
  try {
    const opId = ctx.service.apply(
      ctx.machine.id,
      {
        conflictPolicy: 'keepRemote',
        plugins: [
          { name: 'demo-a', action: 'update', syncConfig: false, syncData: false },
          { name: 'demo-b', action: 'update', syncConfig: false, syncData: false },
        ],
      },
      {},
      ctx.t,
    )
    const snapshot = await waitForOperation(ctx.service, opId, ctx.t)
    assert.equal(snapshot.state, 'done', snapshot.error)
    assert.equal(snapshot.error, undefined)
    assert.deepEqual(
      snapshot.steps.map((step) => step.label),
      ['Update demo-a', 'Update demo-b'],
    )
    assert.ok(snapshot.steps.every((step) => step.state === 'done'))
    assert.ok(snapshot.steps.every((step) => step.detail?.includes('Updated')))
    assert.deepEqual(snapshot.result?.applied, ['demo-a', 'demo-b'])

    // Each plugin is removed first, then inspected, then installed with the local version pinned.
    const aRemove = ctx.calls.findIndex((call) => call.type === 'remove' && call.name === 'demo-a')
    const aInspect = ctx.calls.findIndex((call) => call.type === 'inspect' && call.spec === 'demo-a@2.0.0')
    const aInstall = ctx.calls.findIndex((call) => call.type === 'install' && call.spec === 'demo-a@2.0.0')
    assert.ok(aRemove !== -1 && aInspect !== -1 && aInstall !== -1)
    assert.ok(aRemove < aInspect && aInspect < aInstall)
    const bRemove = ctx.calls.findIndex((call) => call.type === 'remove' && call.name === 'demo-b')
    const bInspect = ctx.calls.findIndex((call) => call.type === 'inspect' && call.spec === 'demo-b@3.0.0')
    const bInstall = ctx.calls.findIndex((call) => call.type === 'install' && call.spec === 'demo-b@3.0.0')
    assert.ok(bRemove !== -1 && bInspect !== -1 && bInstall !== -1)
    assert.ok(bRemove < bInspect && bInspect < bInstall)
    assert.ok(aInstall < bRemove, 'batch update handles plugins sequentially')
    const installCall = ctx.calls[aInstall]
    assert.equal(installCall.options.saveExact, true)
  } finally {
    await rm(ctx.root, { recursive: true, force: true })
  }
})

test('uninstall treats a profile lock timeout as success when the plugin is already gone', async () => {
  const ctx = await setup()
  try {
    let removeCalls = 0
    ctx.api.removeBundle = async () => {
      removeCalls += 1
      // The other writer finishes the removal while our request is waiting for the lock.
      ctx.setRemoteState({})
      throw new RemoteApiError(
        'FILE_LOCK_TIMEOUT',
        'Remote pluginManager/removeBundle failed: atomic-write: timed out waiting for the writer lock at /home/x/.dsh-remote-workspace/home/profiles/remote/package.json.lock',
      )
    }
    const opId = ctx.service.apply(
      ctx.machine.id,
      {
        conflictPolicy: 'keepRemote',
        plugins: [{ name: 'demo-a', action: 'uninstall', syncConfig: false, syncData: false }],
      },
      {},
      ctx.t,
    )
    const snapshot = await waitForOperation(ctx.service, opId, ctx.t)
    assert.equal(snapshot.state, 'done', snapshot.error)
    assert.deepEqual(snapshot.result?.applied, ['demo-a'])
    assert.equal(removeCalls, 2, 'one lock-timeout retry is made before checking the remote state')
    assert.ok(snapshot.logs.some((line) => line.includes('retrying removal of demo-a')))
    assert.ok(snapshot.logs.some((line) => line.includes('already gone; uninstall treated as complete')))
  } finally {
    await rm(ctx.root, { recursive: true, force: true })
  }
})

test('uninstall retries after a profile lock timeout and succeeds when the lock clears', async () => {
  const ctx = await setup()
  try {
    let removeCalls = 0
    ctx.api.removeBundle = async () => {
      removeCalls += 1
      if (removeCalls === 1) {
        throw new RemoteApiError(
          'FILE_LOCK_TIMEOUT',
          'Remote pluginManager/removeBundle failed: atomic-write: timed out waiting for the writer lock at /home/x/.dsh-remote-workspace/home/profiles/remote/package.json.lock',
        )
      }
      ctx.setRemoteState({})
      return { application: 'applied', changed: true }
    }
    const opId = ctx.service.apply(
      ctx.machine.id,
      {
        conflictPolicy: 'keepRemote',
        plugins: [{ name: 'demo-a', action: 'uninstall', syncConfig: false, syncData: false }],
      },
      {},
      ctx.t,
    )
    const snapshot = await waitForOperation(ctx.service, opId, ctx.t)
    assert.equal(snapshot.state, 'done', snapshot.error)
    assert.deepEqual(snapshot.result?.applied, ['demo-a'])
    assert.equal(removeCalls, 2)
    assert.ok(snapshot.logs.some((line) => line.includes('Uninstalled on remote: demo-a')))
  } finally {
    await rm(ctx.root, { recursive: true, force: true })
  }
})

test('uninstall reports a clear error when the profile lock remains busy and the plugin stays installed', async () => {
  const ctx = await setup()
  try {
    let removeCalls = 0
    ctx.api.removeBundle = async () => {
      removeCalls += 1
      throw new RemoteApiError(
        'FILE_LOCK_TIMEOUT',
        'Remote pluginManager/removeBundle failed: atomic-write: timed out waiting for the writer lock at /home/x/.dsh-remote-workspace/home/profiles/remote/package.json.lock',
      )
    }
    const opId = ctx.service.apply(
      ctx.machine.id,
      {
        conflictPolicy: 'keepRemote',
        plugins: [{ name: 'demo-a', action: 'uninstall', syncConfig: false, syncData: false }],
      },
      {},
      ctx.t,
    )
    const snapshot = await waitForOperation(ctx.service, opId, ctx.t)
    assert.equal(snapshot.state, 'error')
    assert.equal(removeCalls, 2)
    assert.match(snapshot.error ?? '', /Another remote plugin operation is still using the profile lock/)
  } finally {
    await rm(ctx.root, { recursive: true, force: true })
  }
})
