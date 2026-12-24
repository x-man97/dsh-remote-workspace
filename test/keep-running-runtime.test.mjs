import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTranslator } from '../lib/host/i18n.js'
import { RemoteApi } from '../lib/host/remote-api/client.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { FakeTransport } from './helpers.mjs'

const en = createTranslator('en')
const DSH_VERSION = '0.3.0-rc.3'
const REMOTE_HOME = '/home/drw-test'
const REMOTE_ROOT = `${REMOTE_HOME}/.dsh-remote-workspace`
const RUN_FILE = `${REMOTE_ROOT}/run/remote.json`

function fakeTransport(run) {
  const transport = new FakeTransport('ssh')
  transport.files.set(RUN_FILE, `${JSON.stringify(run)}\n`)
  transport.execHandler = async (command) => {
    if (command.includes('echo "$HOME"')) return { code: 0, stdout: `${REMOTE_HOME}\n`, stderr: '', timedOut: false }
    if (command.includes('uname -s')) {
      return {
        code: 0,
        stdout: [
          'OS=Linux',
          'ARCH=x86_64',
          'NODE_BIN=/usr/bin/node',
          'NODE_VER=v24.22.3',
          'NPM_BIN=/usr/bin/npm',
          'CURL=/usr/bin/curl',
          'TAR=/usr/bin/tar',
        ].join('\n'),
        stderr: '',
        timedOut: false,
      }
    }
    if (command.includes('kill -0')) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    if (command.includes('&& echo OK || echo MISSING')) {
      return { code: 0, stdout: 'OK\n', stderr: '', timedOut: false }
    }
    if (command.includes('&& echo YES || echo NO')) {
      return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  return transport
}

async function prepare(root, input, run, { stubProviderSync = true } = {}) {
  await mkdir(join(root, 'profile'), { recursive: true })
  await mkdir(join(root, 'home'), { recursive: true })
  const ctx = {
    get: (name) =>
      name === 'profileContext'
        ? { dir: join(root, 'profile'), home: join(root, 'home'), installAnchor: '' }
        : undefined,
  }
  const service = new RemoteWorkspaceService(ctx)
  service.updateSettings({ dshVersionOverride: DSH_VERSION })
  const machine = service.addManualMachine(
    {
      name: 'Runtime Box',
      host: '10.0.0.5',
      port: 22,
      user: 'alice',
      credentialMode: 'remote-native',
      ...input,
    },
    en,
  )
  const localPort = await service.getLocalPort(machine.id, en)
  const transport = fakeTransport({ ...run, localPort })
  service.connectTransport = async () => transport
  const originalConnect = RemoteApi.connect
  RemoteApi.connect = async () => ({})
  let syncCalls = 0
  if (stubProviderSync) {
    service.syncModelProviders = async () => {
      syncCalls += 1
      return { changed: false }
    }
  }
  return {
    service,
    machine,
    transport,
    localPort,
    syncCalls: () => syncCalls,
    restore: () => {
      RemoteApi.connect = originalConnect
    },
  }
}

async function waitForOperation(service, opId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = service.getOperation(opId, en)
    if (snapshot.state !== 'running') return snapshot
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`operation ${opId} did not finish`)
}

const BASE_RUN = {
  pid: 4242,
  version: DSH_VERSION,
  remotePort: 43123,
  launchUrl: 'http://127.0.0.1:43123/?token=test-token',
  token: 'test-token',
  startedAt: '2026-12-24T00:00:00.000Z',
  credentialMode: 'remote-native',
}

test('keepRunningRuntime keeps a live runtime across changed host settings without stopping it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-keep-running-'))
  const setup = await prepare(
    root,
    { keepRunningRuntime: true, envVars: { NEW_VAR: '2' }, credentialMode: 'local-env' },
    { ...BASE_RUN, envVars: { OLD_VAR: '1' } },
  )
  try {
    const opId = setup.service.connect(setup.machine.id, en)
    const snapshot = await waitForOperation(setup.service, opId)
    assert.equal(snapshot.state, 'done', `connect failed: ${snapshot.error ?? ''}\n${(snapshot.logs ?? []).join('\n')}`)
    assert.equal(
      setup.transport.execCalls.some((call) => call.command.includes('kill -TERM')),
      false,
      'the running runtime must not be stopped',
    )
    assert.equal(setup.transport.execCalls.some((call) => call.command.includes('kill -KILL')), false)
    assert.equal(setup.syncCalls(), 0, 'model-provider config is not rewritten while keeping the runtime')
    assert.ok(snapshot.logs.some((line) => line.includes('keeping it running without a restart')))
    assert.ok(snapshot.logs.some((line) => line.includes('existing startup settings')))
    const state = await setup.service.getStateView('en')
    assert.equal(state.machines.find((item) => item.id === setup.machine.id)?.status.state, 'connected')
    assert.equal(setup.service.sessions.get(setup.machine.id)?.run?.pid, BASE_RUN.pid)
    assert.ok(setup.transport.files.has(RUN_FILE), 'the runtime run file stays in place')
  } finally {
    setup.service.disconnect(setup.machine.id)
    setup.restore()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await rm(root, { recursive: true, force: true })
  }
})

test('a matching running runtime is still reused when keepRunningRuntime is off', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-reuse-running-'))
  const setup = await prepare(root, {}, BASE_RUN)
  try {
    const opId = setup.service.connect(setup.machine.id, en)
    const snapshot = await waitForOperation(setup.service, opId)
    assert.equal(snapshot.state, 'done', `connect failed: ${snapshot.error ?? ''}\n${(snapshot.logs ?? []).join('\n')}`)
    assert.equal(
      setup.transport.execCalls.some((call) => call.command.includes('kill -TERM')),
      false,
      'an unchanged runtime is reused',
    )
    assert.ok(snapshot.logs.some((line) => line.includes('Reusing running remote instance')))
    assert.equal(setup.syncCalls(), 1)
  } finally {
    setup.service.disconnect(setup.machine.id)
    setup.restore()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await rm(root, { recursive: true, force: true })
  }
})
