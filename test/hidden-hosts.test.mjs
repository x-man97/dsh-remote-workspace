import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTranslator } from '../lib/host/i18n.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { createLocalStore } from '../lib/host/store.js'

function serviceFor(root) {
  const ctx = {
    get: (name) =>
      name === 'profileContext'
        ? { dir: join(root, 'profile'), home: join(root, 'home'), installAnchor: '' }
        : undefined,
  }
  return new RemoteWorkspaceService(ctx)
}

test('hiddenHosts store normalizes ids and persists round-trip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-hidden-store-'))
  try {
    const store = createLocalStore(root)
    assert.deepEqual(store.hiddenHosts.load(), [])
    store.hiddenHosts.save(['wsl:Ubuntu', 'ssh:dev'])
    assert.deepEqual(store.hiddenHosts.load(), ['wsl:Ubuntu', 'ssh:dev'])
    await writeFile(join(root, 'hidden-hosts.json'), JSON.stringify([' a ', 'a', '', 5, 'b', null]))
    assert.deepEqual(store.hiddenHosts.load(), ['a', 'b'])
    await writeFile(join(root, 'hidden-hosts.json'), JSON.stringify({ not: 'an array' }))
    assert.deepEqual(store.hiddenHosts.load(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('service hides/shows hosts persistently and cleans up hidden entries on removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-hidden-service-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const first = service.addManualMachine({ name: 'Hidden Test A', host: '127.0.0.1', port: 22, user: 'u' }, t)
    const second = service.addManualMachine({ name: 'Hidden Test B', host: '127.0.0.2', port: 22, user: 'u' }, t)

    const listed = service.listMachines()
    assert.equal(listed.find((item) => item.id === first.id)?.hidden, undefined)
    assert.equal(listed.find((item) => item.id === second.id)?.hidden, undefined)

    const hidden = service.setMachineHidden(first.id, true, t)
    assert.equal(hidden.hidden, true)
    assert.equal(service.listMachines().find((item) => item.id === first.id)?.hidden, true)
    assert.equal(service.listMachines().find((item) => item.id === second.id)?.hidden, undefined)
    // Hiding twice is idempotent and does not duplicate the id.
    service.setMachineHidden(first.id, true, t)

    const stateView = await service.getStateView('en')
    assert.equal(stateView.machines.find((item) => item.id === first.id)?.hidden, true)
    assert.equal(stateView.machines.find((item) => item.id === second.id)?.hidden, undefined)

    const store = createLocalStore(join(root, 'profile', 'data', 'dsh-remote-workspace'))
    assert.deepEqual(store.hiddenHosts.load(), [first.id])
    const persisted = JSON.parse(await readFile(join(root, 'profile', 'data', 'dsh-remote-workspace', 'hidden-hosts.json'), 'utf8'))
    assert.deepEqual(persisted, [first.id])

    // A fresh service instance sees the persisted hidden flag.
    const reloaded = serviceFor(root)
    assert.equal(reloaded.listMachines().find((item) => item.id === first.id)?.hidden, true)

    const shown = reloaded.setMachineHidden(first.id, false, t)
    assert.equal(shown.hidden, undefined)
    assert.equal(reloaded.listMachines().find((item) => item.id === first.id)?.hidden, undefined)
    assert.deepEqual(createLocalStore(join(root, 'profile', 'data', 'dsh-remote-workspace')).hiddenHosts.load(), [])

    // Removing a hidden manual machine also removes its hidden entry.
    reloaded.setMachineHidden(first.id, true, t)
    reloaded.removeManualMachine(first.id, t)
    assert.deepEqual(createLocalStore(join(root, 'profile', 'data', 'dsh-remote-workspace')).hiddenHosts.load(), [])

    assert.throws(() => reloaded.setMachineHidden('m-missing', true, t))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
