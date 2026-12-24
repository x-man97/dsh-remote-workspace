import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { callTool, setupAgent } from './agent-fixture.mjs'

test('registers the 13 declared remote tools with disposers', async () => {
  const fx = await setupAgent()
  try {
    const manifest = JSON.parse(await readFile(new URL('../dsh.plugin.json', import.meta.url), 'utf8'))
    const { definitions, disposers } = fx.registerTools()
    assert.equal(definitions.length, 13)
    assert.deepEqual(definitions.map((item) => item.name).sort(), [...manifest.contributes.tools].sort())
    assert.equal(disposers.length, 13)
    assert.equal(typeof disposers[0], 'function')
  } finally {
    await fx.cleanup()
  }
})

test('read tools return machines, workspaces, plugin rows and pagination', async () => {
  const fx = await setupAgent({ remoteState: { 'demo-a': '1.0.0' } })
  try {
    const { definitions } = fx.registerTools()
    const exec = { agent: fx.agent }

    const list = await callTool(definitions, 'remote_workspace_list', {}, exec)
    assert.equal(list.ok, true)
    const machine = list.value.machines.find((item) => item.id === fx.machine.id)
    assert.equal(machine.state, 'connected')
    assert.equal(machine.keepRunningRuntime, false, 'the keep-running option is off by default')
    assert.deepEqual(machine.workspaces.map((item) => item.title), ['proj'])
    assert.equal(machine.workspaces[0].sessionCount, 2)
    assert.ok(!JSON.stringify(list).includes('tok-secret'))
    assert.ok(!JSON.stringify(list).includes('password'))

    const status = await callTool(definitions, 'remote_workspace_status', { machine: 'Demo Box' }, exec)
    assert.equal(status.ok, true)
    assert.equal(status.value.machine.id, fx.machine.id)
    assert.equal(status.value.machine.keepRunningRuntime, false)
    assert.equal(status.value.status.state, 'connected')

    const byName = await callTool(
      definitions,
      'remote_workspace_status',
      { machine: 'demo box', includeWorkspaces: true },
      exec,
    )
    assert.equal(byName.ok, true)
    assert.equal(byName.value.workspaces.length, 1)

    const unknown = await callTool(definitions, 'remote_workspace_status', { machine: 'nope' }, exec)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'UNKNOWN_MACHINE')

    const plugins = await callTool(definitions, 'remote_plugins_list', { machine: 'Demo Box' }, exec)
    assert.equal(plugins.ok, true)
    const rows = Object.fromEntries(plugins.value.rows.map((row) => [row.name, row]))
    assert.equal(rows['demo-a'].status, 'version-mismatch')
    assert.equal(rows['demo-a'].localVersion, '2.0.0')
    assert.equal(rows['demo-a'].remoteVersion, '1.0.0')
    assert.equal(rows['demo-b'].status, 'not-installed')

    const paged = await callTool(
      definitions,
      'remote_plugins_list',
      { machine: 'Demo Box', limit: 1, offset: 0 },
      exec,
    )
    assert.equal(paged.value.rows.length, 1)
    assert.equal(paged.value.nextOffset, 1)

    const filtered = await callTool(
      definitions,
      'remote_plugins_list',
      { machine: 'Demo Box', filter: 'DEMO-A' },
      exec,
    )
    assert.equal(filtered.value.total, 1)
    assert.equal(filtered.value.rows[0].name, 'demo-a')

    const ops = await callTool(definitions, 'remote_operation_status', {}, exec)
    assert.equal(ops.ok, true)
    assert.ok(Array.isArray(ops.value.operations))
  } finally {
    await fx.cleanup()
  }
})

test('danger-full-access sessions run write tools without asking for approval', async () => {
  const fx = await setupAgent({ sandboxMode: 'danger-full-access', approval: 'rejected' })
  try {
    const { definitions } = fx.registerTools()
    const subscription = fx.service.subscribeUiEvents(0, 2000)
    const result = await callTool(
      definitions,
      'remote_workspace_disconnect',
      { machine: 'Demo Box' },
      { agent: fx.agent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.value.state, 'disconnected')
    assert.equal(fx.approvalCalls.length, 0)
    const delivered = await subscription
    assert.equal(delivered.events.length, 1)
    assert.equal(delivered.events[0].type, 'close-remote')
    assert.deepEqual(delivered.events[0].payload, { machineId: fx.machine.id })
  } finally {
    await fx.cleanup()
  }
})

test('write tools request one-shot approval and fail closed on non-grant outcomes', async () => {
  const allowed = await setupAgent({ sandboxMode: 'workspace-write', approval: 'allowed-once' })
  try {
    const { definitions } = allowed.registerTools()
    const result = await callTool(
      definitions,
      'remote_workspace_disconnect',
      { machine: 'Demo Box' },
      { agent: allowed.agent },
    )
    assert.equal(result.ok, true)
    assert.equal(allowed.approvalCalls.length, 1)
    const request = allowed.approvalCalls[0]
    assert.equal(request.toolName, 'remote_workspace_disconnect')
    assert.equal(request.callId, 'call-1')
    assert.equal(request.agent, allowed.agent)
    assert.equal(typeof request.reason, 'string')
    assert.ok(request.reason.length > 0)
  } finally {
    await allowed.cleanup()
  }

  for (const [outcome, code] of [
    ['rejected', 'APPROVAL_DENIED'],
    ['cancelled', 'APPROVAL_CANCELLED'],
    ['unavailable', 'APPROVAL_UNAVAILABLE'],
  ]) {
    const fx = await setupAgent({ sandboxMode: 'workspace-write', approval: outcome })
    try {
      const { definitions } = fx.registerTools()
      const result = await callTool(
        definitions,
        'remote_workspace_disconnect',
        { machine: 'Demo Box' },
        { agent: fx.agent },
      )
      assert.equal(result.ok, false)
      assert.equal(result.error.code, code)
      assert.equal(fx.service.getMachineStatus(fx.machine.id).state, 'connected', 'rejected write must not run')
    } finally {
      await fx.cleanup()
    }
  }

  const noChannel = await setupAgent({ sandboxMode: 'workspace-write' })
  try {
    const { definitions } = noChannel.registerTools()
    const result = await callTool(
      definitions,
      'remote_workspace_disconnect',
      { machine: 'Demo Box' },
      { agent: noChannel.agent },
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'APPROVAL_UNAVAILABLE')
    assert.equal(noChannel.service.getMachineStatus(noChannel.machine.id).state, 'connected')
  } finally {
    await noChannel.cleanup()
  }

  const noAgent = await setupAgent({ sandboxMode: 'workspace-write', approval: 'allowed-once' })
  try {
    const { definitions } = noAgent.registerTools()
    const result = await callTool(definitions, 'remote_workspace_disconnect', { machine: 'Demo Box' }, {})
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'APPROVAL_UNAVAILABLE')
    assert.equal(noAgent.approvalCalls.length, 0)
  } finally {
    await noAgent.cleanup()
  }

  const throwing = await setupAgent({
    sandboxMode: 'workspace-write',
    approval: () => {
      throw new Error('approval backend broke')
    },
  })
  try {
    const { definitions } = throwing.registerTools()
    const result = await callTool(
      definitions,
      'remote_workspace_disconnect',
      { machine: 'Demo Box' },
      { agent: throwing.agent },
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'APPROVAL_UNAVAILABLE')
  } finally {
    await throwing.cleanup()
  }
})

test('remote_workspace_open pushes an open-remote UI event and keeps tokens out of the tool result', async () => {
  const fx = await setupAgent()
  try {
    const { definitions } = fx.registerTools()
    const subscription = fx.service.subscribeUiEvents(0, 2000)
    const result = await callTool(
      definitions,
      'remote_workspace_open',
      { machine: 'Demo Box', workspace: 'proj' },
      { agent: fx.agent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.value.state, 'connected')
    assert.equal(result.value.delivered, true)
    assert.equal(result.value.url, 'http://127.0.0.1:50000/')
    assert.equal(result.value.localPort, 50000)
    assert.equal(result.value.workspace.id, 'ws-1')
    assert.ok(!JSON.stringify(result).includes('tok-secret'))

    const delivered = await subscription
    assert.equal(delivered.events.length, 1)
    assert.equal(delivered.events[0].type, 'open-remote')
    assert.equal(delivered.events[0].payload.machineId, fx.machine.id)
    assert.equal(delivered.events[0].payload.workspace.id, 'ws-1')
    assert.ok(delivered.events[0].payload.url.includes('tok-secret'))
    assert.equal(fx.approvalCalls.length, 0, 'already connected open does not ask for approval')

    const missing = await callTool(
      definitions,
      'remote_workspace_open',
      { machine: 'Demo Box', workspace: 'does-not-exist' },
      { agent: fx.agent },
    )
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'UNKNOWN_WORKSPACE')
  } finally {
    await fx.cleanup()
  }
})

test('plugin plan/apply keeps planId, requires explicit build approval and rejects stale/expired plans', async () => {
  const fx = await setupAgent({
    sandboxMode: 'danger-full-access',
    installBundle: async (spec, options, { setState }) => {
      if (!Array.isArray(options.approvedBuilds) || options.approvedBuilds.length === 0) {
        return { application: 'failed', pendingBuilds: ['esbuild'], error: { code: 'build-blocked' } }
      }
      const [name, version] = spec.split('@')
      setState({ ...Object.fromEntries([['demo-a', '2.0.0']]), [name]: version })
      return { application: 'applied', changed: true, bundle: name, version }
    },
  })
  try {
    const { definitions } = fx.registerTools()
    const exec = { agent: fx.agent }

    const plan = await callTool(
      definitions,
      'remote_plugin_plan',
      { machine: 'Demo Box', plugins: ['demo-a', 'demo-b'], conflictPolicy: 'keepRemote' },
      exec,
    )
    assert.equal(plan.ok, true)
    assert.match(plan.value.planId, /^plan-/)
    assert.equal(typeof plan.value.expiresAt, 'number')
    assert.equal(plan.value.conflictPolicy, 'keepRemote')
    assert.deepEqual(plan.value.items.map((item) => item.action), ['install', 'install'])
    assert.equal(fx.calls.some((call) => call.type === 'install'), false, 'plan must not install')

    const blocked = await callTool(
      definitions,
      'remote_plugin_apply',
      { planId: plan.value.planId, waitMs: 5000 },
      exec,
    )
    assert.equal(blocked.ok, true)
    assert.equal(blocked.value.state, 'error')
    assert.equal(blocked.value.errorCode, 'BUILD_APPROVAL_REQUIRED')
    assert.deepEqual(blocked.value.result.pendingBuilds, ['esbuild'])
    assert.equal(blocked.value.result.planId, plan.value.planId)
    assert.deepEqual(blocked.value.result.applied, [])

    const invalid = await callTool(
      definitions,
      'remote_plugin_apply',
      { planId: plan.value.planId, approvedBuilds: ['not-pending'], waitMs: 5000 },
      exec,
    )
    assert.equal(invalid.ok, true)
    assert.equal(invalid.value.state, 'error')
    assert.equal(invalid.value.errorCode, 'INVALID_APPROVED_BUILDS')

    const retried = await callTool(
      definitions,
      'remote_plugin_apply',
      { planId: plan.value.planId, approvedBuilds: ['esbuild'], waitMs: 5000 },
      exec,
    )
    assert.equal(retried.ok, true)
    assert.equal(retried.value.state, 'done', retried.value.error)
    assert.deepEqual(retried.value.result.applied, ['demo-a', 'demo-b'])
    assert.equal(retried.value.result.planId, plan.value.planId)
    const approvedCalls = fx.calls.filter(
      (call) => call.type === 'install' && Array.isArray(call.options.approvedBuilds) && call.options.approvedBuilds.includes('esbuild'),
    )
    assert.equal(approvedCalls.length, 2)

    // Stale fingerprint: the remote bundle set changes between plan and apply.
    fx.setRemoteState({})
    const freshPlan = await callTool(
      definitions,
      'remote_plugin_plan',
      { machine: 'Demo Box', plugins: ['demo-a'] },
      exec,
    )
    fx.setRemoteState({ 'demo-b': '3.0.0' })
    const stale = await callTool(
      definitions,
      'remote_plugin_apply',
      { planId: freshPlan.value.planId, waitMs: 1000 },
      exec,
    )
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'PLAN_STALE')

    const expiring = await callTool(
      definitions,
      'remote_plugin_plan',
      { machine: 'Demo Box', plugins: ['demo-a'] },
      exec,
    )
    const realNow = Date.now
    Date.now = () => realNow() + 11 * 60 * 1000
    try {
      const expired = await callTool(
        definitions,
        'remote_plugin_apply',
        { planId: expiring.value.planId, waitMs: 1000 },
        exec,
      )
      assert.equal(expired.ok, false)
      assert.equal(expired.error.code, 'PLAN_EXPIRED')
    } finally {
      Date.now = realNow
    }

    const missing = await callTool(
      definitions,
      'remote_plugin_apply',
      { planId: 'plan-does-not-exist', waitMs: 1000 },
      exec,
    )
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'PLAN_NOT_FOUND')
  } finally {
    await fx.cleanup()
  }
})

test('sync and uninstall tools run internal plans; operations can be listed and cancelled', async () => {
  let releaseInstall
  const installGate = new Promise((resolve) => {
    releaseInstall = resolve
  })
  const fx = await setupAgent({
    sandboxMode: 'danger-full-access',
    remoteState: { 'demo-a': '2.0.0', 'demo-b': '3.0.0' },
    installBundle: async (spec, options) => {
      await installGate
      const [name, version] = spec.split('@')
      return { application: 'applied', changed: true, bundle: name, version }
    },
  })
  try {
    const { definitions } = fx.registerTools()
    const exec = { agent: fx.agent }

    const sync = await callTool(
      definitions,
      'remote_plugin_sync',
      { machine: 'Demo Box', plugins: ['demo-a'], waitMs: 5000 },
      exec,
    )
    assert.equal(sync.ok, true)
    assert.match(sync.value.planId, /^plan-/)

    const uninstall = await callTool(
      definitions,
      'remote_plugin_uninstall',
      { machine: 'Demo Box', plugins: ['demo-b'], waitMs: 5000 },
      exec,
    )
    assert.equal(uninstall.ok, true)
    assert.equal(uninstall.value.state, 'done', uninstall.value.error)
    assert.ok(fx.calls.some((call) => call.type === 'remove' && call.name === 'demo-b'))

    // Start an install that hangs, list operations, then cancel it cooperatively.
    const hangingPlan = await callTool(
      definitions,
      'remote_plugin_plan',
      { machine: 'Demo Box', plugins: [{ name: 'demo-b', action: 'install' }] },
      exec,
    )
    assert.equal(hangingPlan.ok, true)
    const started = await callTool(
      definitions,
      'remote_plugin_apply',
      { planId: hangingPlan.value.planId, waitMs: 0 },
      exec,
    )
    assert.equal(started.ok, true)
    assert.equal(started.value.state, 'running')
    const opId = started.value.opId

    const listed = await callTool(definitions, 'remote_operation_status', { machine: 'Demo Box' }, exec)
    assert.equal(listed.ok, true)
    assert.ok(listed.value.operations.some((op) => op.opId === opId))

    const cancel = await callTool(definitions, 'remote_operation_cancel', { opId }, exec)
    assert.equal(cancel.ok, true)
    assert.equal(cancel.value.cancelled, true)
    assert.equal(cancel.value.snapshot.state, 'error')
    assert.equal(cancel.value.snapshot.errorCode, 'ABORTED')
    releaseInstall()
    await new Promise((resolve) => setTimeout(resolve, 20))

    const detail = await callTool(definitions, 'remote_operation_status', { opId }, exec)
    assert.equal(detail.ok, true)
    assert.equal(detail.value.operation.errorCode, 'ABORTED')
  } finally {
    releaseInstall()
    await fx.cleanup()
  }
})
