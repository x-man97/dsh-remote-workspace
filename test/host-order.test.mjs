import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyHostOrder, moveHostId } from '../lib/shared/host-order.js'
import { registerRoutes } from '../lib/host/routes.js'
import { createTranslator } from '../lib/host/i18n.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { createLocalStore } from '../lib/host/store.js'
import { ROUTE_PREFIX } from '../lib/shared/types.js'

function serviceFor(root) {
  const ctx = {
    get: (name) =>
      name === 'profileContext'
        ? { dir: join(root, 'profile'), home: join(root, 'home'), installAnchor: '' }
        : undefined,
  }
  return new RemoteWorkspaceService(ctx)
}

test('host order helpers sort saved hosts first and move before/after targets', () => {
  const machines = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
  assert.deepEqual(
    applyHostOrder(machines, ['c', 'unknown', 'a']).map((machine) => machine.id),
    ['c', 'a', 'b', 'd'],
  )
  assert.deepEqual(applyHostOrder(machines, []).map((machine) => machine.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(applyHostOrder(machines, ['b', 'b']).map((machine) => machine.id), ['b', 'a', 'c', 'd'])

  assert.deepEqual(moveHostId(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a'])
  assert.deepEqual(moveHostId(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b'])
  assert.deepEqual(moveHostId(['a', 'b', 'c'], 'b', 'b', 'before'), ['a', 'b', 'c'])
  assert.deepEqual(moveHostId(['a', 'b', 'c'], 'missing', 'a', 'after'), ['a', 'b', 'c'])
})

test('hostOrder store normalizes ids and persists round-trip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-order-store-'))
  try {
    const store = createLocalStore(root)
    assert.deepEqual(store.hostOrder.load(), [])
    store.hostOrder.save(['wsl:Ubuntu', 'ssh:dev'])
    assert.deepEqual(store.hostOrder.load(), ['wsl:Ubuntu', 'ssh:dev'])
    await writeFile(join(root, 'host-order.json'), JSON.stringify([' a ', 'a', '', 5, 'b', null]))
    assert.deepEqual(store.hostOrder.load(), ['a', 'b'])
    await writeFile(join(root, 'host-order.json'), JSON.stringify({ not: 'an array' }))
    assert.deepEqual(store.hostOrder.load(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('service persists host order and appends omitted hosts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-order-service-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const first = service.addManualMachine({ name: 'Order A', host: '127.0.0.1', port: 22, user: 'u' }, t)
    const second = service.addManualMachine({ name: 'Order B', host: '127.0.0.2', port: 22, user: 'u' }, t)
    const third = service.addManualMachine({ name: 'Order C', host: '127.0.0.3', port: 22, user: 'u' }, t)
    const manualIds = [first.id, second.id, third.id]
    assert.deepEqual(
      service.listMachines().filter((machine) => manualIds.includes(machine.id)).map((machine) => machine.id),
      manualIds,
    )

    const initialIds = service.listMachines().map((machine) => machine.id)
    const reversed = [...initialIds].reverse()
    const ordered = service.setMachineOrder(reversed, t)
    assert.deepEqual(ordered.map((machine) => machine.id), reversed)
    assert.deepEqual(service.listMachines().map((machine) => machine.id), reversed)

    const dataDir = join(root, 'profile', 'data', 'dsh-remote-workspace')
    assert.deepEqual(
      JSON.parse(await readFile(join(dataDir, 'host-order.json'), 'utf8')),
      reversed,
    )
    const reloaded = serviceFor(root)
    assert.deepEqual(reloaded.listMachines().map((machine) => machine.id), reversed)

    const partial = reloaded.setMachineOrder([third.id, first.id], t)
    const expectedPartial = [
      third.id,
      first.id,
      ...reversed.filter((id) => id !== third.id && id !== first.id),
    ]
    assert.deepEqual(partial.map((machine) => machine.id), expectedPartial)
    assert.deepEqual(reloaded.listMachines().map((machine) => machine.id), expectedPartial)
    assert.deepEqual(createLocalStore(dataDir).hostOrder.load(), expectedPartial)

    assert.throws(() => reloaded.setMachineOrder(['missing-host'], t))
    assert.throws(() => reloaded.setMachineOrder([first.id, first.id], t))
    assert.throws(() => reloaded.setMachineOrder([first.id, ''], t))
    assert.throws(() => reloaded.setMachineOrder('not-an-array', t))

    reloaded.removeManualMachine(first.id, t)
    assert.equal(createLocalStore(dataDir).hostOrder.load().includes(first.id), false)
    assert.deepEqual(createLocalStore(dataDir).hiddenHosts.load(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('machines/order route forwards a valid order and rejects malformed payloads', async () => {
  const calls = []
  const routes = registerRoutes(
    {
      setMachineOrder(ids) {
        calls.push(ids)
        return ids.map((id) => ({ id }))
      },
    },
    {},
    {},
  )
  const route = routes.find((item) => item.path === `${ROUTE_PREFIX}/machines/order`)
  assert.ok(route)
  const call = async (body) => {
    const response = await route.fetch(
      new Request(`http://127.0.0.1${ROUTE_PREFIX}/machines/order`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-drw-locale': 'en' },
        body: JSON.stringify(body),
      }),
    )
    return { status: response.status, data: await response.json() }
  }

  const accepted = await call({ machineIds: ['host-b', 'host-a'] })
  assert.equal(accepted.status, 200)
  assert.deepEqual(accepted.data, { ok: true, value: { machineIds: ['host-b', 'host-a'] } })
  assert.deepEqual(calls, [['host-b', 'host-a']])

  const malformed = await call({ machineIds: ['host-a', 7] })
  assert.equal(malformed.status, 400)
  assert.equal(malformed.data.ok, false)
  assert.equal(calls.length, 1)
})
