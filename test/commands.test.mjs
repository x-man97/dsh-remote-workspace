import test from 'node:test'
import assert from 'node:assert/strict'

import { callCommand, setupAgent } from './agent-fixture.mjs'

function planIdOf(text) {
  const match = /plan-[a-z0-9]+-\d+/.exec(text)
  assert.ok(match, `plan id not found in: ${text}`)
  return match[0]
}

function opIdOf(text) {
  const match = /op-[a-z0-9]+-\d+/.exec(text)
  assert.ok(match, `operation id not found in: ${text}`)
  return match[0]
}

test('registers only the full /remote-workspace command name and disposes cleanly', async () => {
  const fx = await setupAgent()
  try {
    const { definitions, disposers, getDisposeCount } = fx.registerCommands()
    assert.equal(definitions.length, 1)
    assert.equal(definitions[0].name, 'remote-workspace')
    assert.ok(!definitions.some((definition) => definition.name === 'rw'))
    assert.equal(disposers.length, 1)
    disposers[0]()
    assert.equal(getDisposeCount(), 1)
  } finally {
    await fx.cleanup()
  }
})

test('command parsing handles help, unknown subcommands, options, quotes and missing arguments', async () => {
  const fx = await setupAgent()
  try {
    const { definitions } = fx.registerCommands()

    const help = await callCommand(definitions, ' help')
    assert.equal(help.kind, 'success')
    assert.ok(help.text.includes('/remote-workspace'))
    assert.ok(help.text.includes('apply'))

    const empty = await callCommand(definitions, '')
    assert.equal(empty.kind, 'success')
    assert.ok(empty.text.includes(fx.machine.id))

    const unknown = await callCommand(definitions, ' bogus')
    assert.equal(unknown.kind, 'error')
    assert.ok(unknown.text.includes('bogus'))

    const unknownOption = await callCommand(definitions, ' list --bogus')
    assert.equal(unknownOption.kind, 'error')
    assert.ok(unknownOption.text.includes('--bogus'))

    const missingValue = await callCommand(definitions, ' apply plan-1 --approve-builds')
    assert.equal(missingValue.kind, 'error')

    const missingMachine = await callCommand(definitions, ' status')
    assert.equal(missingMachine.kind, 'error')

    const missingPlugins = await callCommand(definitions, ' install "Demo Box"')
    assert.equal(missingPlugins.kind, 'error')

    const missingPlan = await callCommand(definitions, ' apply')
    assert.equal(missingPlan.kind, 'error')

    const unclosed = await callCommand(definitions, ' status "Demo Box')
    assert.equal(unclosed.kind, 'error')

    const conflict = await callCommand(definitions, ' install "Demo Box" demo-a --config --no-config')
    assert.equal(conflict.kind, 'error')
  } finally {
    await fx.cleanup()
  }
})

test('list, status, plugins and open render readable output without tokens', async () => {
  const fx = await setupAgent({ remoteState: { 'demo-a': '1.0.0' } })
  try {
    const { definitions } = fx.registerCommands()

    const list = await callCommand(definitions, ' list')
    assert.equal(list.kind, 'success')
    assert.ok(list.text.includes(fx.machine.id))
    assert.ok(list.text.includes('proj'))
    assert.ok(!list.text.includes('tok-secret'))

    const status = await callCommand(definitions, ' status "Demo Box"')
    assert.equal(status.kind, 'success')
    assert.ok(status.text.includes(fx.machine.id))
    assert.ok(status.text.includes('127.0.0.1:50000'))

    const plugins = await callCommand(definitions, ' plugins "Demo Box" demo-a')
    assert.equal(plugins.kind, 'success')
    assert.ok(plugins.text.includes('demo-a'))
    assert.ok(plugins.text.includes('2.0.0'))
    assert.ok(plugins.text.includes('1.0.0'))

    const subscription = fx.service.subscribeUiEvents(0, 2000)
    const open = await callCommand(definitions, ' open "Demo Box" proj')
    assert.equal(open.kind, 'success')
    assert.ok(open.text.includes('127.0.0.1:50000'))
    assert.ok(!open.text.includes('tok-secret'))
    const delivered = await subscription
    assert.equal(delivered.events.length, 1)
    assert.equal(delivered.events[0].type, 'open-remote')
    assert.equal(delivered.events[0].payload.workspace.title, 'proj')

    const closeSubscription = fx.service.subscribeUiEvents(delivered.cursor, 2000)
    const disconnect = await callCommand(definitions, ' disconnect "Demo Box"')
    assert.equal(disconnect.kind, 'success')
    assert.equal(fx.service.getMachineStatus(fx.machine.id).state, 'disconnected')
    const closed = await closeSubscription
    assert.equal(closed.events.length, 1)
    assert.equal(closed.events[0].type, 'close-remote')
    assert.deepEqual(closed.events[0].payload, { machineId: fx.machine.id })
  } finally {
    await fx.cleanup()
  }
})

test('install preview -> apply -> build approval retry via slash commands', async () => {
  const fx = await setupAgent({
    installBundle: async (spec, options) => {
      if (!Array.isArray(options.approvedBuilds) || options.approvedBuilds.length === 0) {
        return { application: 'failed', pendingBuilds: ['esbuild'], error: { code: 'build-blocked' } }
      }
      const [name, version] = spec.split('@')
      return { application: 'applied', changed: true, bundle: name, version }
    },
  })
  try {
    const { definitions } = fx.registerCommands()

    const preview = await callCommand(definitions, ' install "Demo Box" demo-a --config')
    assert.equal(preview.kind, 'success', preview.text)
    const planId = planIdOf(preview.text)
    assert.ok(preview.text.includes(`/remote-workspace apply ${planId}`))
    assert.equal(fx.calls.some((call) => call.type === 'install'), false, 'preview must not install')

    const apply = await callCommand(definitions, ` apply ${planId}`)
    assert.equal(apply.kind, 'success', apply.text)
    assert.ok(apply.text.includes(planId))
    const opId = opIdOf(apply.text)
    const snapshot = await fx.waitOp(opId)
    assert.equal(snapshot.state, 'error')
    assert.equal(snapshot.errorCode, 'BUILD_APPROVAL_REQUIRED')

    const detail = await callCommand(definitions, ` ops ${opId}`)
    assert.equal(detail.kind, 'success')
    assert.ok(detail.text.includes('esbuild'))
    assert.ok(detail.text.includes(`--approve-builds`))

    const retry = await callCommand(definitions, ` apply ${planId} --approve-builds esbuild`)
    assert.equal(retry.kind, 'success', retry.text)
    const retryOpId = opIdOf(retry.text)
    const retrySnapshot = await fx.waitOp(retryOpId)
    assert.equal(retrySnapshot.state, 'done', retrySnapshot.error)
    assert.deepEqual(retrySnapshot.result?.applied, ['demo-a'])

    const ops = await callCommand(definitions, ' ops')
    assert.equal(ops.kind, 'success')
    assert.ok(ops.text.includes(retryOpId))

    const cancelSettled = await callCommand(definitions, ` cancel ${retryOpId}`)
    assert.equal(cancelSettled.kind, 'success')
    const cancelMissing = await callCommand(definitions, ' cancel op-does-not-exist')
    assert.equal(cancelMissing.kind, 'error')
  } finally {
    await fx.cleanup()
  }
})

test('unknown plugin and unknown plan surface errors', async () => {
  const fx = await setupAgent()
  try {
    const { definitions } = fx.registerCommands()
    const unknownPlugin = await callCommand(definitions, ' install "Demo Box" nope')
    assert.equal(unknownPlugin.kind, 'error')
    assert.ok(unknownPlugin.text.includes('nope'))

    const unknownPlan = await callCommand(definitions, ' apply plan-missing')
    assert.equal(unknownPlan.kind, 'error')
    assert.ok(unknownPlan.text.includes('plan-missing'))
  } finally {
    await fx.cleanup()
  }
})
