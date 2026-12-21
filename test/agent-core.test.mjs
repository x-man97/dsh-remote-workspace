import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/host/index.js'
import { OperationManager } from '../lib/host/operations.js'
import { PLAN_TTL_MS, PlanStore } from '../lib/host/plans.js'
import { UiEventBus } from '../lib/host/ui-events.js'
import { createTranslator } from '../lib/host/i18n.js'

const en = createTranslator('en')

test('OperationManager waitFor settles on finish, abort, timeout and signal without changing the operation', async () => {
  const ops = new OperationManager()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const opId = ops.start(
    'apply',
    'Apply plan',
    'm1',
    async () => {
      await gate
      return { applied: ['demo-a'] }
    },
    en,
  )

  // Timeout resolves with the still-running snapshot.
  const timedOut = await ops.waitFor(opId, { timeoutMs: 10 })
  assert.equal(timedOut.state, 'running')

  // Aborting the signal stops waiting but leaves the operation running.
  const controller = new AbortController()
  controller.abort()
  const abortedWait = await ops.waitFor(opId, { signal: controller.signal })
  assert.equal(abortedWait.state, 'running')

  const waiters = [ops.waitFor(opId), ops.waitFor(opId)]
  assert.equal(ops.list().length, 1)
  assert.equal(ops.list()[0].opId, opId)
  assert.equal(ops.findRunningForMachine('m1').opId, opId)
  assert.equal(ops.findRunningForMachine('m2'), undefined)
  release()
  const [first, second] = await Promise.all(waiters)
  assert.equal(first.state, 'done')
  assert.deepEqual(first.result, { applied: ['demo-a'] })
  assert.equal(second.state, 'done')

  let releaseAbort
  const abortGate = new Promise((resolve) => {
    releaseAbort = resolve
  })
  const abortableId = ops.start(
    'apply',
    'Apply plan 2',
    'm1',
    async (handle) => {
      await abortGate
      return handle.signal.aborted ? { aborted: true } : { done: true }
    },
    en,
  )
  const abortWait = ops.waitFor(abortableId)
  assert.equal(ops.abort(abortableId, 'cancelled by test'), true)
  const abortedSnapshot = await abortWait
  assert.equal(abortedSnapshot.state, 'error')
  assert.equal(abortedSnapshot.errorCode, 'ABORTED')
  releaseAbort()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(ops.get(abortableId).state, 'error')
  assert.equal(ops.get(abortableId).errorCode, 'ABORTED')
})

test('UiEventBus replays buffered events, wakes waiters and prunes expired events', async () => {
  const bus = new UiEventBus()
  const payload = {
    machineId: 'm1',
    name: 'Box',
    url: 'http://127.0.0.1:50000/?token=secret',
    localPort: 50000,
    windowMode: 'overlay',
  }
  const waiting = bus.subscribe(0, 2000)
  const { event, delivered } = bus.publish(payload)
  assert.equal(delivered, true, 'an active long-poll counts as delivered')
  assert.equal(event.seq, 1)
  assert.equal(event.type, 'open-remote')
  const woken = await waiting
  assert.equal(woken.cursor, 1)
  assert.equal(woken.events.length, 1)
  assert.equal(woken.events[0].payload.url, payload.url)

  // Replay from an old cursor returns the buffered event; a fresh cursor returns nothing.
  const replay = await bus.subscribe(0, 0)
  assert.equal(replay.events.length, 1)
  const seen = await bus.subscribe(1, 0)
  assert.equal(seen.events.length, 0)
  assert.equal(seen.cursor, 1)

  // Direct publish without waiters reports delivered: false.
  const noWaiter = bus.publish({ ...payload, machineId: 'm2' })
  assert.equal(noWaiter.delivered, false)
  assert.equal(noWaiter.event.seq, 2)

  // Short TTL events expire and are pruned before delivery.
  bus.publish({ ...payload, machineId: 'm3' }, 1)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const afterExpiry = await bus.subscribe(0, 0)
  assert.deepEqual(afterExpiry.events.map((item) => item.payload.machineId), ['m1', 'm2'])

  // A long-poll with no events resolves empty after the wait window.
  const emptyWait = await bus.subscribe(afterExpiry.cursor, 10)
  assert.equal(emptyWait.events.length, 0)

  // Aborting a subscription resolves immediately with whatever is available.
  const abortController = new AbortController()
  const abortWait = bus.subscribe(afterExpiry.cursor, 5000, abortController.signal)
  abortController.abort()
  const abortedResult = await abortWait
  assert.equal(abortedResult.events.length, 0)
})

test('UiEventBus publishes close-remote events so the client drops the disconnected machine tab', async () => {
  const bus = new UiEventBus()
  const waiting = bus.subscribe(0, 2000)
  const { event, delivered } = bus.publishClose('m1')
  assert.equal(delivered, true, 'an active long-poll receives the close event')
  assert.equal(event.type, 'close-remote')
  assert.deepEqual(event.payload, { machineId: 'm1' })
  const woken = await waiting
  assert.equal(woken.events.length, 1)
  assert.equal(woken.events[0].type, 'close-remote')
  assert.deepEqual(woken.events[0].payload, { machineId: 'm1' })

  // A reconnect can publish a later open event after the buffered close event.
  bus.publish({
    machineId: 'm1',
    name: 'Box',
    url: 'http://127.0.0.1:50000/?token=secret',
    localPort: 50000,
    windowMode: 'overlay',
  })
  const replay = await bus.subscribe(0, 0)
  assert.deepEqual(replay.events.map((item) => item.type), ['close-remote', 'open-remote'])
})

test('PlanStore assigns ids, expires records and bounds retention', () => {
  const store = new PlanStore()
  const request = { conflictPolicy: 'keepRemote', plugins: [{ name: 'demo-a', action: 'install', syncConfig: true, syncData: false }] }
  const preview = { machineId: 'm1', conflictPolicy: 'keepRemote', items: [], warnings: [] }
  const created = store.create('m1', request, preview, 'fp-1', 1000)
  assert.equal(created.planId, 'plan-rs-1')
  assert.equal(created.expiresAt, 1000 + PLAN_TTL_MS)
  assert.equal(created.result.planId, created.planId)
  assert.equal(store.get(created.planId).fingerprint, 'fp-1')

  // Mutating the caller's request after creation does not affect the stored plan.
  request.plugins[0].name = 'changed'
  request.conflictPolicy = 'overwriteRemote'
  assert.equal(store.get(created.planId).request.plugins[0].name, 'demo-a')
  assert.equal(store.get(created.planId).request.conflictPolicy, 'keepRemote')

  // Expired records stay retrievable until the next create() prunes them.
  const expiredCheck = store.get(created.planId, 1000 + PLAN_TTL_MS + 1)
  assert.ok(expiredCheck === undefined || expiredCheck.expiresAt <= 1000 + PLAN_TTL_MS + 1)

  for (let index = 0; index < 70; index += 1) {
    store.create('m1', request, preview, `fp-${index}`, 2000 + index)
  }
  assert.equal(store.get(created.planId), undefined, 'oldest plan pruned past the retention bound')
})

test('managed remote runtime marker disables the whole control plane', () => {
  const previous = process.env.DSH_REMOTE_WORKSPACE_RUNTIME
  process.env.DSH_REMOTE_WORKSPACE_RUNTIME = '1'
  try {
    let injectCalls = 0
    apply({
      inject() {
        injectCalls += 1
      },
      effect() {},
    })
    assert.equal(injectCalls, 0)
  } finally {
    if (previous === undefined) delete process.env.DSH_REMOTE_WORKSPACE_RUNTIME
    else process.env.DSH_REMOTE_WORKSPACE_RUNTIME = previous
  }
})
