import test from 'node:test'
import assert from 'node:assert/strict'

import { hasRunningOperation, runningOperationMachineIds } from '../lib/shared/operation-state.js'
import { workspaceMachineIdsToLoad } from '../lib/shared/workspace-state.js'

const op = (overrides) => ({
  opId: 'op',
  kind: 'connect',
  title: 'Connect',
  state: 'running',
  steps: [],
  logs: [],
  startedAt: 0,
  ...overrides,
})

test('concurrent running operations keep every machine busy instead of only the last one', () => {
  const operations = [
    op({ opId: 'a', machineId: 'host-a' }),
    op({ opId: 'b', machineId: 'host-b' }),
    op({ opId: 'c', kind: 'apply', machineId: 'host-a' }),
    op({ opId: 'd', machineId: 'host-c', state: 'done' }),
    op({ opId: 'e', machineId: 'host-d', state: 'error' }),
    op({ opId: 'f', state: 'running' }),
  ]
  assert.deepEqual(runningOperationMachineIds(operations), ['host-a', 'host-b'])
  assert.deepEqual(runningOperationMachineIds(operations, 'connect'), ['host-a', 'host-b'])
  assert.equal(hasRunningOperation(operations), true)
  assert.equal(hasRunningOperation(operations.filter((item) => item.state !== 'running')), false)
})

test('connecting another host only schedules that host for its initial workspace load', () => {
  const loaded = new Set(['host-a'])
  assert.deepEqual(workspaceMachineIdsToLoad(['host-a', 'host-b'], loaded), ['host-b'])
  assert.deepEqual(workspaceMachineIdsToLoad(['host-a'], loaded), [])
  assert.deepEqual(workspaceMachineIdsToLoad([], loaded), [])
})
