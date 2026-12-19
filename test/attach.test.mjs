import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseAttachHostInput, normalizeAttachRecord, normalizeSshConfig } from '../lib/host/attach/config.js'
import { DOCKER_RELAY_SCRIPT, DockerExecMux } from '../lib/host/attach/docker-exec.js'
import { discoverLocalDockerContainers, parseDockerPsOutput } from '../lib/host/attach/docker-discovery.js'
import { parseDockerInspect, parseDockerLaunchLogs, sanitizeDetectDiagnostic } from '../lib/host/attach/runtime-detect.js'
import { createTranslator } from '../lib/host/i18n.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'

const en = createTranslator('en')

async function makeService() {
  const root = await mkdtemp(join(tmpdir(), 'drw-attach-'))
  const profileDir = join(root, 'profile')
  const homeDir = join(root, 'home')
  await mkdir(join(profileDir, 'node_modules', 'demo-a'), { recursive: true })
  await mkdir(join(profileDir, 'node_modules', 'demo-b'), { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({ dependencies: { 'demo-a': '^2.0.0', 'demo-b': '^3.0.0' }, dsh: { profile: { bundles: ['demo-a', 'demo-b'] } } }),
  )
  await writeFile(
    join(profileDir, 'node_modules', 'demo-a', 'package.json'),
    JSON.stringify({ name: 'demo-a', version: '2.0.0', description: 'Demo A' }),
  )
  await writeFile(
    join(profileDir, 'node_modules', 'demo-b', 'package.json'),
    JSON.stringify({ name: 'demo-b', version: '3.0.0', description: 'Demo B' }),
  )
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir, home: homeDir, installAnchor: '' }
      return undefined
    },
  }
  const service = new RemoteWorkspaceService(ctx)
  return { root, profileDir, homeDir, service, cleanup: () => rm(root, { recursive: true, force: true }) }
}

async function waitOp(service, opId) {
  return service.waitForOperation(opId, { timeoutMs: 5000 }, en)
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  await new Promise((resolve) => server.close(() => resolve()))
}

function createMockDsh() {
  const state = {
    token: 'tok-secret-123',
    bundles: new Map(),
    inspectCalls: [],
    installCalls: [],
    removeCalls: [],
    restartNext: false,
    tokenExchanges: 0,
    server: undefined,
    port: 0,
    url: '',
  }
  const sendRpc = (res, value) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'server-response', result: { ok: true, value } }))
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/') {
        if (url.searchParams.get('token') === state.token) {
          state.tokenExchanges += 1
          res.writeHead(303, { 'set-cookie': 'drw-dsh-session=ok; Path=/; HttpOnly', location: './' })
          res.end()
        } else {
          res.writeHead(401)
          res.end('bad token')
        }
        return
      }
      const cookie = String(req.headers.cookie ?? '')
      if (req.method === 'POST' && url.pathname.startsWith('/api/') && !cookie.includes('drw-dsh-session=ok')) {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let payload = {}
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        payload = {}
      }
      const endpoint = url.pathname.slice('/api/'.length)
      const args = payload?.payload?.args ?? {}
      if (endpoint === 'pluginManager/listBundles') {
        sendRpc(res, [...state.bundles.values()])
        return
      }
      if (endpoint === 'pluginManager/inspect') {
        state.inspectCalls.push(args.spec)
        const name = args.spec.includes('@', 1) ? args.spec.slice(0, args.spec.lastIndexOf('@')) : args.spec
        sendRpc(res, { status: 'accepted', kind: 'registry', bundle: true, name })
        return
      }
      if (endpoint === 'pluginManager/installBundle') {
        const spec = typeof args.spec === 'string' ? args.spec : String(args.spec ?? '')
        const name = spec.includes('@', 1) ? spec.slice(0, spec.lastIndexOf('@')) : spec
        const restart = state.restartNext
        state.restartNext = false
        state.installCalls.push({ spec, options: args.options ?? {}, restart })
        if (!restart) state.bundles.set(name, { name, version: '2.0.0', installed: true, enabled: true, removable: true, availability: 'profile' })
        sendRpc(res, { application: restart ? 'restart-required' : 'applied', bundle: name, version: '2.0.0' })
        return
      }
      if (endpoint === 'pluginManager/removeBundle') {
        const name = String(args.name ?? '')
        state.removeCalls.push(name)
        state.bundles.delete(name)
        sendRpc(res, { application: 'applied', bundle: name })
        return
      }
      res.writeHead(404)
      res.end(`unknown endpoint ${endpoint}`)
    })
  })
  state.server = server
  return {
    state,
    async start() {
      state.port = await listen(server)
      state.url = `http://127.0.0.1:${state.port}/?token=${state.token}`
      return state.port
    },
    close: () => closeServer(server),
  }
}

test('attach config validates carriers, stores secrets separately and supports update/clear semantics', async () => {
  const { service, root, cleanup } = await makeService()
  try {
    const t = en
    assert.throws(() => parseAttachHostInput({ carrier: { kind: 'ssh-tcp', targetHost: '127.0.0.1', targetPort: 3080 } }, undefined, t), (e) => e.code === 'INVALID_ATTACH_CONFIG')
    assert.throws(() => parseAttachHostInput({ carrier: { kind: 'docker-exec', via: 'ssh', container: 'bad name', targetPort: 3080 } }, undefined, t), (e) => e.code === 'INVALID_ATTACH_CONFIG')
    assert.throws(() => parseAttachHostInput({ carrier: { kind: 'local-tcp', targetPort: 0 } }, undefined, t), (e) => e.code === 'INVALID_ATTACH_CONFIG')
    assert.throws(() => parseAttachHostInput({ carrier: { kind: 'local-tcp', targetPort: 3080 }, token: 'x', launchUrl: 'http://127.0.0.1:3080/' }, undefined, t), (e) => e.code === 'INVALID_ATTACH_CONFIG')
    assert.equal(normalizeAttachRecord({ id: 'x', name: 'x', createdAt: 1, carrier: { kind: 'local-tcp', targetPort: 3080 } }).carrier.kind, 'local-tcp')
    assert.equal(normalizeAttachRecord({ id: 'x', name: 'x', createdAt: 1, carrier: { kind: 'ssh-tcp', targetPort: 3080 } }), undefined)
    assert.equal(normalizeSshConfig({ host: 'h', user: 'u' }).port, 22)
    const dockerTarget = parseAttachHostInput(
      { carrier: { kind: 'docker-exec', via: 'local', container: 'dsh', targetHost: '172.18.0.7', targetPort: 3080 } },
      undefined,
      t,
    )
    assert.equal(dockerTarget.record.carrier.kind === 'docker-exec' ? dockerTarget.record.carrier.targetHost : undefined, '172.18.0.7')
    assert.equal(dockerTarget.record.carrier.kind === 'docker-exec' ? dockerTarget.record.carrier.targetPort : undefined, 3080)
    const dockerDefault = parseAttachHostInput(
      { carrier: { kind: 'docker-exec', via: 'local', container: 'dsh', targetPort: 3080 } },
      undefined,
      t,
    )
    assert.equal(dockerDefault.record.carrier.kind === 'docker-exec' ? dockerDefault.record.carrier.targetHost : undefined, undefined)

    const created = service.addAttachHost(
      { name: 'Local DSH', carrier: { kind: 'local-tcp', targetPort: 43123 }, token: 'secret-token-1' },
      t,
    )
    assert.equal(created.source, 'attach')
    assert.equal(created.ownership, 'attached')
    assert.equal(created.hasToken, true)
    assert.deepEqual(created.attach.carrier, { kind: 'local-tcp', targetPort: 43123 })
    const stateText = JSON.stringify(await service.getStateView('en'))
    assert.equal(stateText.includes('secret-token-1'), false)
    const dataDir = join(root, 'profile', 'data', 'dsh-remote-workspace')
    assert.equal((await readFile(join(dataDir, 'attach-hosts.json'), 'utf8')).includes('secret-token-1'), false)
    assert.equal(JSON.parse(await readFile(join(dataDir, 'machine-secrets.json'), 'utf8'))[created.id].token, 'secret-token-1')

    const updated = service.updateAttachHost(
      created.id,
      { name: 'Renamed', carrier: { kind: 'local-tcp', targetPort: 43123 }, launchUrl: 'http://127.0.0.1:43123/?token=url-token-2' },
      t,
    )
    assert.equal(updated.name, 'Renamed')
    assert.equal(JSON.parse(await readFile(join(dataDir, 'machine-secrets.json'), 'utf8'))[created.id].token, 'url-token-2')
    const cleared = service.updateAttachHost(
      created.id,
      { name: 'Renamed', carrier: { kind: 'local-tcp', targetPort: 43123 }, clearToken: true },
      t,
    )
    assert.equal(cleared.hasToken, undefined)
    assert.equal(JSON.parse(await readFile(join(dataDir, 'machine-secrets.json'), 'utf8'))[created.id], undefined)

    service.removeAttachHost(created.id, t)
    assert.equal(service.listMachines().some((m) => m.id === created.id), false)
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'attach-hosts.json'), 'utf8')), [])
  } finally {
    service.dispose()
    await cleanup()
  }
})

test('local-tcp attach connects to an external DSH, opens its window, survives port conflicts and never stops it', async () => {
  const { service, cleanup } = await makeService()
  const mock = createMockDsh()
  const port = await mock.start()
  let blocker
  try {
    const created = service.addAttachHost(
      { name: 'External', carrier: { kind: 'local-tcp', targetPort: port }, token: mock.state.token },
      en,
    )
    const firstOp = service.connect(created.id, en)
    const first = await waitOp(service, firstOp)
    assert.equal(first.state, 'done', first.error)
    assert.equal(service.getMachineStatus(created.id).state, 'connected')
    const localPort = service.getMachineStatus(created.id).localPort
    assert.ok(localPort > 0)
    const opened = await service.openWindow(created.id, en)
    assert.equal(opened.localPort, localPort)
    assert.ok(opened.url.startsWith(`http://127.0.0.1:${localPort}/?token=`))
    assert.ok(opened.url.includes(encodeURIComponent(mock.state.token)))
    const view = await service.getRemotePluginsView(created.id, en)
    assert.equal(view.rows.find((row) => row.name === 'demo-a')?.status, 'not-installed')

    service.disconnect(created.id)
    assert.equal(service.getMachineStatus(created.id).state, 'disconnected')
    assert.equal(mock.state.tokenExchanges, 1)
    // External server keeps serving; the plugin never owns its lifecycle.
    const secondOp = service.connect(created.id, en)
    const second = await waitOp(service, secondOp)
    assert.equal(second.state, 'done', second.error)
    assert.equal(mock.state.tokenExchanges, 2)

    const occupiedPort = service.getMachineStatus(created.id).localPort
    service.disconnect(created.id)
    blocker = net.createServer()
    await listen(blocker)
    // listen(server) picks a random port; bind the previously used port explicitly instead.
    await new Promise((resolve) => blocker.close(resolve))
    blocker = net.createServer()
    await new Promise((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(occupiedPort, '127.0.0.1', resolve)
    })
    const thirdOp = service.connect(created.id, en)
    const third = await waitOp(service, thirdOp)
    assert.equal(third.state, 'done', third.error)
    const newPort = service.getMachineStatus(created.id).localPort
    assert.notEqual(newPort, occupiedPort)
    assert.equal(service.getMachineStatus(created.id).state, 'connected')
    assert.equal(mock.state.tokenExchanges, 3)

    assert.throws(() => service.stopRuntime(created.id, en), (error) => error.code === 'NOT_MANAGED')
    service.disconnect(created.id)
    assert.equal(service.getMachineStatus(created.id).state, 'disconnected')
  } finally {
    service.dispose()
    if (blocker !== undefined) await closeServer(blocker).catch(() => undefined)
    await mock.close()
    await cleanup()
  }
})

test('attached plugin install/uninstall requires explicit confirmation, skips sync/restart and reports restart-required', async () => {
  const { service, cleanup } = await makeService()
  const mock = createMockDsh()
  const port = await mock.start()
  try {
    const created = service.addAttachHost(
      { name: 'External Plugins', carrier: { kind: 'local-tcp', targetPort: port }, token: mock.state.token },
      en,
    )
    assert.equal((await waitOp(service, service.connect(created.id, en))).state, 'done')

    const plan = await service.plan(
      created.id,
      { plugins: [{ name: 'demo-a', action: 'install', syncConfig: true, syncData: true }], conflictPolicy: 'keepRemote' },
      en,
    )
    assert.equal(plan.external, true)
    assert.equal(plan.items[0].action, 'install')
    assert.equal(plan.items[0].canInstall, true)
    assert.deepEqual(plan.items[0].configEntries, [])
    assert.deepEqual(plan.items[0].dataFiles, [])
    assert.ok(plan.warnings.some((line) => line.includes('External instance')))
    await assert.rejects(
      () => service.plan(created.id, { plugins: [{ name: 'demo-a', action: 'update', syncConfig: false, syncData: false }], conflictPolicy: 'keepRemote' }, en),
      (error) => error.code === 'ATTACH_UNSUPPORTED_OPERATION',
    )
    await assert.rejects(
      () => service.plan(created.id, { plugins: [{ name: 'demo-a', action: 'sync', syncConfig: true, syncData: true }], conflictPolicy: 'keepRemote' }, en),
      (error) => error.code === 'ATTACH_UNSUPPORTED_OPERATION',
    )

    await assert.rejects(() => service.applyPlan(plan.planId, {}, en), (error) => error.code === 'ATTACH_CONFIRMATION_REQUIRED')
    assert.equal(mock.state.installCalls.length, 0)
    assert.equal(mock.state.inspectCalls.length, 0)

    const applied = await waitOp(service, await service.applyPlan(plan.planId, { confirmExternal: true }, en))
    assert.equal(applied.state, 'done', applied.error)
    assert.equal(applied.result.external, true)
    assert.deepEqual(applied.result.applied, ['demo-a'])
    assert.equal(applied.result.restartRequired, undefined)
    assert.equal(mock.state.installCalls.length, 1)
    assert.equal(mock.state.bundles.has('demo-a'), true)
    assert.equal(service.getMachineStatus(created.id).state, 'connected')
    assert.equal(mock.state.tokenExchanges, 1)

    const afterInstall = await service.getRemotePluginsView(created.id, en)
    assert.equal(afterInstall.rows.find((row) => row.name === 'demo-a')?.status, 'installed')
    await assert.rejects(
      () => service.createPluginPlan(created.id, [{ name: 'demo-a' }], undefined, en),
      (error) => error.code === 'ATTACH_UNSUPPORTED_OPERATION',
    )

    const uninstallPlan = await service.plan(
      created.id,
      { plugins: [{ name: 'demo-a', action: 'uninstall', syncConfig: true, syncData: true }], conflictPolicy: 'keepRemote' },
      en,
    )
    await assert.rejects(() => service.applyPlan(uninstallPlan.planId, {}, en), (error) => error.code === 'ATTACH_CONFIRMATION_REQUIRED')
    const removed = await waitOp(service, await service.applyPlan(uninstallPlan.planId, { confirmExternal: true }, en))
    assert.equal(removed.state, 'done', removed.error)
    assert.equal(mock.state.removeCalls.includes('demo-a'), true)
    assert.equal(mock.state.bundles.has('demo-a'), false)

    const restartPlan = await service.plan(
      created.id,
      { plugins: [{ name: 'demo-b', action: 'install', syncConfig: false, syncData: false }], conflictPolicy: 'keepRemote' },
      en,
    )
    mock.state.restartNext = true
    const restartSnap = await waitOp(service, await service.applyPlan(restartPlan.planId, { confirmExternal: true }, en))
    assert.equal(restartSnap.state, 'done', restartSnap.error)
    assert.equal(restartSnap.result.restartRequired, true)
    assert.ok(restartSnap.logs.some((line) => line.includes('restart')))
    assert.equal(service.getMachineStatus(created.id).state, 'connected')
    assert.equal(mock.state.tokenExchanges, 1)
    assert.equal(mock.state.server.listening, true)

    const planForTool = await service.createPluginPlan(created.id, [{ name: 'demo-b', action: 'install' }], undefined, en)
    assert.equal(service.getPlanOwnership(planForTool.planId, en), 'attached')
    await assert.rejects(() => service.createPluginPlan(created.id, [{ name: 'demo-b', action: 'sync' }], undefined, en), (error) => error.code === 'ATTACH_UNSUPPORTED_OPERATION')

    // Optional dshHome enables a read-only workspace listing without reconnecting the session.
    const dshHome = join(service.paths.dataDir, 'mock-dsh-home')
    await mkdir(join(dshHome, 'storages'), { recursive: true })
    await writeFile(
      join(dshHome, 'storages', 'workspace.json'),
      JSON.stringify({ global: { workspaceIds: ['w1'] }, tables: { workspaces: { w1: { path: '/repo', title: 'Repo', sessionIds: ['s1'], updatedAt: '2026-12-19T00:00:00.000Z' } } } }),
    )
    service.updateAttachHost(
      created.id,
      { name: created.name, carrier: { kind: 'local-tcp', targetPort: port }, dshHome },
      en,
    )
    assert.equal(service.getMachineStatus(created.id).state, 'connected')
    const workspaces = await service.getRemoteWorkspaces(created.id, en)
    assert.equal(workspaces.length, 1)
    assert.equal(workspaces[0].title, 'Repo')
    assert.equal(workspaces[0].path, '/repo')
  } finally {
    service.dispose()
    await mock.close()
    await cleanup()
  }
})

test('attach failures map to stable codes and do not poison a later retry', async () => {
  const { service, cleanup } = await makeService()
  const mock = createMockDsh()
  const port = await mock.start()
  let unusedPort = 0
  try {
    const created = service.addAttachHost(
      { name: 'Wrong Token', carrier: { kind: 'local-tcp', targetPort: port }, token: 'wrong' },
      en,
    )
    const bad = await waitOp(service, service.connect(created.id, en))
    assert.equal(bad.state, 'error')
    assert.equal(bad.errorCode, 'ATTACH_AUTH_FAILED')
    assert.equal(service.getMachineStatus(created.id).state, 'failed')

    service.updateAttachHost(
      created.id,
      { name: 'Wrong Token', carrier: { kind: 'local-tcp', targetPort: port }, token: mock.state.token },
      en,
    )
    const good = await waitOp(service, service.connect(created.id, en))
    assert.equal(good.state, 'done', good.error)
    assert.equal(service.getMachineStatus(created.id).state, 'connected')

    const temp = net.createServer()
    unusedPort = await listen(temp)
    await new Promise((resolve) => temp.close(resolve))
    const unreachable = service.addAttachHost(
      { name: 'Unreachable', carrier: { kind: 'local-tcp', targetPort: unusedPort }, token: 'token' },
      en,
    )
    const failed = await waitOp(service, service.connect(unreachable.id, en))
    assert.equal(failed.state, 'error')
    assert.equal(failed.errorCode, 'ATTACH_UNREACHABLE')
    assert.equal(service.getMachineStatus(unreachable.id).state, 'failed')

    service.updateAttachHost(
      created.id,
      { name: 'No Token', carrier: { kind: 'local-tcp', targetPort: port }, clearToken: true },
      en,
    )
    service.disconnect(created.id)
    const missing = await waitOp(service, service.connect(created.id, en))
    assert.equal(missing.state, 'error')
    assert.equal(missing.errorCode, 'ATTACH_TOKEN_MISSING')
  } finally {
    service.dispose()
    await mock.close()
    await cleanup()
  }
})

test('docker ps parsing is whitelist-only, tolerant and bounded', async () => {
  const rows = [
    { ID: 'abcdef1234567890abcdef', Names: '/api', Image: 'dsh:latest', State: 'running', Status: 'Up 3 hours', Ports: '127.0.0.1:3080->3080/tcp', Labels: 'secret=label', Env: 'TOKEN=secret' },
    { ID: '1234567890abcdef123456', Names: 'one,two', Image: 'other:1', State: 'running', Status: 'Up', Ports: '' },
    { ID: 'fedcba0987654321fedcba', Names: '', Image: '', State: 'running', Status: 'Up', Ports: '' },
  ]
  const parsed = parseDockerPsOutput([...rows.map((row) => JSON.stringify(row)), 'not json', '', JSON.stringify({ Names: 'missing-id' })].join('\n'))
  assert.equal(parsed.invalidLines, 2)
  assert.equal(parsed.containers.length, 3)
  assert.deepEqual(Object.keys(parsed.containers[0]).sort(), ['id', 'image', 'name', 'ports', 'shortId', 'state', 'status'])
  assert.equal(parsed.containers[0].name, 'api')
  assert.equal(parsed.containers[0].shortId, 'abcdef123456')
  assert.equal(parsed.containers[1].name, 'one')
  assert.equal(parsed.containers[2].name, 'fedcba098765')
  assert.equal(JSON.stringify(parsed.containers).includes('secret'), false)

  const many = Array.from({ length: 250 }, (_, index) => JSON.stringify({ ID: `id-${index}`, Names: `c-${index}` })).join('\n')
  assert.equal(parseDockerPsOutput(many).containers.length, 200)
  assert.deepEqual(parseDockerPsOutput('').containers, [])
  const local = await discoverLocalDockerContainers()
  assert.equal(typeof local.available, 'boolean')
  assert.ok(Array.isArray(local.containers))
})

test('docker runtime detection parses DSH_HOME and launch token from inspect/current-run logs safely', () => {
  const logs = [
    '\u001b[32m[dsh] DSH_HOME=/home/dsh/.dsh\u001b[0m',
    'starting web...',
    'dsh web: http://172.18.0.7:3080/?token=old-token',
    'dsh web: http://172.18.0.7:3080/?token=new-token%2Bvalue',
  ].join('\n')
  const parsed = parseDockerLaunchLogs(logs)
  assert.equal(parsed.dshHome, '/home/dsh/.dsh')
  assert.equal(parsed.token, 'new-token+value')
  assert.equal(parsed.targetHost, '172.18.0.7')
  assert.equal(parsed.targetPort, 3080)

  const publicUrl = parseDockerLaunchLogs('dsh web: https://dsh.example.com/ui/?token=public-token\n')
  assert.equal(publicUrl.token, 'public-token')
  assert.equal(publicUrl.targetPort, 443)
  assert.equal(publicUrl.targetHost, undefined)
  assert.equal(publicUrl.dshHome, undefined)

  const inspect = parseDockerInspect(
    JSON.stringify([{ Config: { Env: ['DSH_HOME=/env/home', 'NODE_ENV=production'] }, State: { Running: true, StartedAt: '2026-12-19T00:00:00.000000000Z' } }]),
  )
  assert.deepEqual(inspect, { env: ['DSH_HOME=/env/home', 'NODE_ENV=production'], startedAt: '2026-12-19T00:00:00.000000000Z', running: true })
  assert.equal(parseDockerInspect('not json'), undefined)
  assert.equal(sanitizeDetectDiagnostic('leaked token=abc123&x=1 and token=xyz').includes('abc123'), false)
  assert.equal(sanitizeDetectDiagnostic('leaked token=abc123&x=1 and token=xyz').includes('xyz'), false)
})

function childDuplex(child) {
  return Duplex.from({ readable: child.stdout, writable: child.stdin })
}

function collectAtLeast(stream, expected, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const onData = (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      if (total >= expected) {
        cleanup()
        resolve(Buffer.concat(chunks))
      }
    }
    const onError = (error) => {
      cleanup()
      reject(error)
    }
    const cleanup = () => {
      clearTimeout(timer)
      stream.removeListener('data', onData)
      stream.removeListener('error', onError)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`timed out waiting for ${expected} bytes (received ${total})`))
    }, timeoutMs)
    stream.on('data', onData)
    stream.on('error', onError)
  })
}

async function waitExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null) return true
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill()
      resolve(false)
    }, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

test('docker exec relay mux multiplexes channels and applies per-channel backpressure through the real helper script', { timeout: 30000 }, async () => {
  const echoServer = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('error', () => {})
  })
  const big = Buffer.alloc(1024 * 1024, 0x5a)
  const pushServer = net.createServer((socket) => {
    socket.end(big)
    socket.on('error', () => {})
  })
  const echoPort = await listen(echoServer)
  const pushPort = await listen(pushServer)
  const child = spawn(process.execPath, ['-e', DOCKER_RELAY_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  const stream = childDuplex(child)
  let mux
  try {
    mux = await DockerExecMux.start(stream, { stderrText: () => stderr, readyTimeoutMs: 8000 })
    const [chA, chB] = await Promise.all([mux.openChannel(echoPort), mux.openChannel(echoPort)])
    const payloadA = Buffer.from('hello-attach-relay-A')
    const payloadB = Buffer.from('hello-attach-relay-B')
    const readA = collectAtLeast(chA, payloadA.length)
    const readB = collectAtLeast(chB, payloadB.length)
    chA.write(payloadA)
    chB.write(payloadB)
    assert.deepEqual(await readA, payloadA)
    assert.deepEqual(await readB, payloadB)
    chA.close()
    chB.close()

    const push = await mux.openChannel(pushPort)
    // Do not read for a moment: helper must stop at the credit window instead of buffering without bound.
    await new Promise((resolve) => setTimeout(resolve, 80))
    const received = await collectAtLeast(push, big.length)
    assert.equal(received.length, big.length)
    assert.equal(received.equals(big), true)
    push.close()

    const temp = net.createServer()
    const closedPort = await listen(temp)
    await new Promise((resolve) => temp.close(resolve))
    await assert.rejects(() => mux.openChannel(closedPort), /container target unavailable/)

    mux.close()
    mux = undefined
    assert.equal(await waitExit(child), true)
  } finally {
    if (mux !== undefined) mux.close()
    if (child.exitCode === null) child.kill()
    stream.destroy()
    await closeServer(echoServer)
    await closeServer(pushServer)
  }
})
