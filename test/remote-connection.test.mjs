import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import net from 'node:net'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { createTranslator } from '../lib/host/i18n.js'
import { normalizeRemoteConnectionInput } from '../lib/host/remote-connection.js'
import {
  parseRemoteNetworkAddresses,
  parseRemoteNetworkAddressesText,
  REMOTE_NETWORK_ADDRESS_SCRIPT,
} from '../lib/host/remote-addresses.js'
import { buildSshStartScript, readRunInfo, startRuntime } from '../lib/host/runtime/manager.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { Tunnel } from '../lib/host/tunnel/forward.js'
import { WSL_FORWARD_RELAY_SCRIPT } from '../lib/host/wsl/forward-relay-script.js'
import { effectiveRemoteConnection, remoteConnectionOrigin } from '../lib/shared/remote-connection.js'
import { FakeTransport, makePaths, makeRuntime } from './helpers.mjs'

const en = createTranslator('en')

test('remote connection helpers resolve default port, public address and preview URL', () => {
  const base = { enabled: true, bindHost: '192.168.1.10' }
  assert.deepEqual(effectiveRemoteConnection(base), { bindHost: '192.168.1.10', port: 3080 })
  assert.equal(remoteConnectionOrigin(base), 'http://192.168.1.10:3080')
  assert.deepEqual(effectiveRemoteConnection({ ...base, port: 8080, publicHost: 'dsh.lan' }), {
    bindHost: '192.168.1.10',
    port: 8080,
    publicHost: 'dsh.lan',
  })
  assert.equal(remoteConnectionOrigin({ ...base, port: 8080, publicHost: 'dsh.lan' }), 'http://dsh.lan:8080')
  assert.deepEqual(effectiveRemoteConnection({ enabled: true, bindHost: '[fd00::10]' }), {
    bindHost: 'fd00::10',
    port: 3080,
  })
  assert.equal(remoteConnectionOrigin({ enabled: true, bindHost: 'fd00::10' }), 'http://[fd00::10]:3080')
  assert.equal(
    remoteConnectionOrigin({ enabled: true, bindHost: 'fd00::10', publicHost: '2001:db8::5', port: 8443 }),
    'http://[2001:db8::5]:8443',
  )
  // A public host equal to the bind address is omitted so DSH advertises the bind address directly.
  assert.equal(effectiveRemoteConnection({ ...base, publicHost: '192.168.1.10' }).publicHost, undefined)
  assert.equal(effectiveRemoteConnection({ ...base, enabled: false }), undefined)
  assert.equal(effectiveRemoteConnection({ enabled: true }), undefined)
})

test('normalizeRemoteConnectionInput accepts only usable non-loopback IPv4 and IPv6 bind addresses', () => {
  assert.deepEqual(
    normalizeRemoteConnectionInput({
      enabled: true,
      bindHost: ' 192.168.1.10 ',
      publicHost: 'DSH.lan.',
      port: 3081,
    }),
    { ok: true, value: { enabled: true, bindHost: '192.168.1.10', publicHost: 'DSH.lan', port: 3081 } },
  )
  assert.deepEqual(normalizeRemoteConnectionInput({ enabled: false, bindHost: 'bad' }), { ok: true })
  assert.deepEqual(normalizeRemoteConnectionInput(null), { ok: true })
  assert.deepEqual(
    normalizeRemoteConnectionInput({
      enabled: true,
      bindHost: '[fd00::10]',
      publicHost: '[2001:db8::5]',
      port: 3081,
    }),
    { ok: true, value: { enabled: true, bindHost: 'fd00::10', publicHost: '2001:db8::5', port: 3081 } },
  )
  assert.equal(normalizeRemoteConnectionInput({ enabled: true }).error, 'bindRequired')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: '127.0.0.1' }).error, 'bindLoopback')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: '::1' }).error, 'bindLoopback')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: '0.0.0.0' }).error, 'bindInvalid')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: '::' }).error, 'bindInvalid')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: 'fe80::1' }).error, 'bindInvalid')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: 'ff02::1' }).error, 'bindInvalid')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: '169.254.1.5' }).error, 'bindInvalid')
  assert.equal(normalizeRemoteConnectionInput({ enabled: true, bindHost: 'dsh.lan' }).error, 'bindInvalid')
  assert.equal(
    normalizeRemoteConnectionInput({ enabled: true, bindHost: '192.168.1.10', publicHost: 'http://dsh.lan' }).error,
    'publicInvalid',
  )
  assert.equal(
    normalizeRemoteConnectionInput({ enabled: true, bindHost: '192.168.1.10', publicHost: 'localhost' }).error,
    'publicInvalid',
  )
  assert.equal(
    normalizeRemoteConnectionInput({ enabled: true, bindHost: '192.168.1.10', publicHost: '::1' }).error,
    'publicInvalid',
  )
  assert.equal(
    normalizeRemoteConnectionInput({ enabled: true, bindHost: '192.168.1.10', port: 70000 }).error,
    'portInvalid',
  )
})

test('parseRemoteNetworkAddresses filters unusable entries, deduplicates and sorts by address', () => {
  assert.deepEqual(
    parseRemoteNetworkAddresses(
      [
        'warning',
        `DRW_NETWORK_ADDRESSES=${JSON.stringify([
          { name: 'eth1', address: '10.0.0.5' },
          { name: 'lo', address: '127.0.0.1' },
          { name: 'link', address: '169.254.2.3' },
          { name: 'eth0', address: '192.168.1.10' },
          { name: 'eth0', address: 'fd00::10' },
          { name: 'link6', address: 'fe80::1' },
          { name: 'loop6', address: '::1' },
          { name: 'dup', address: '10.0.0.5' },
          { name: 'bad', address: 'not-an-ip' },
        ])}`,
      ].join('\n'),
    ),
    [
      { name: 'eth1', address: '10.0.0.5' },
      { name: 'eth0', address: '192.168.1.10' },
      { name: 'eth0', address: 'fd00::10' },
    ],
  )
  assert.equal(parseRemoteNetworkAddresses('no marker'), undefined)
  assert.equal(parseRemoteNetworkAddresses('DRW_NETWORK_ADDRESSES=not json'), undefined)
})

test('remote network-address probe is valid JavaScript and emits parseable JSON', () => {
  const output = execFileSync(process.execPath, ['-e', REMOTE_NETWORK_ADDRESS_SCRIPT], { encoding: 'utf8' })
  assert.ok(Array.isArray(parseRemoteNetworkAddresses(output)))
})

test('parseRemoteNetworkAddressesText handles Linux ip -o and macOS/Linux ifconfig output', () => {
  assert.deepEqual(
    parseRemoteNetworkAddressesText(
      [
        '1: lo    inet 127.0.0.1/8 scope host lo',
        '1: lo    inet 10.255.255.254/32 scope global lo',
        '2: eth0    inet 192.168.1.10/24 brd 192.168.1.255 scope global eth0',
        '2: eth0    inet6 fd00::10/64 scope global',
        '2: eth0    inet6 fe80::10/64 scope link',
        '3: tailscale0    inet 100.64.0.5/32 scope global tailscale0',
        '4: eth1    inet 169.254.2.3/16 scope link eth1',
      ].join('\n'),
    ),
    [
      { name: 'tailscale0', address: '100.64.0.5' },
      { name: 'eth0', address: '192.168.1.10' },
      { name: 'eth0', address: 'fd00::10' },
    ],
  )
  assert.deepEqual(
    parseRemoteNetworkAddressesText(
      [
        'en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
        '\tinet 192.168.31.61 netmask 0xffffff00 broadcast 192.168.31.255',
        '\tinet6 2001:db8::5 prefixlen 64 autoconf',
        '\tinet6 fe80::1%en0 prefixlen 64 scopeid 0x4',
        'lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384',
        '\tinet 127.0.0.1 netmask 0xff000000',
      ].join('\n'),
    ),
    [
      { name: 'en0', address: '192.168.31.61' },
      { name: 'en0', address: '2001:db8::5' },
    ],
  )
})

test('start script binds the selected interface and advertises the optional public host', () => {
  const base = {
    paths: makePaths('/remote/root'),
    rt: makeRuntime('/remote/root'),
    localPort: 50123,
    extraEnv: {},
  }
  const loopback = buildSshStartScript(base)
  assert.match(loopback, /--host 127\.0\.0\.1 --port 0 --no-open --trusted-host 127\.0\.0\.1:50123/)

  const direct = buildSshStartScript({
    ...base,
    remoteConnection: { bindHost: '192.168.1.10', port: 3080 },
  })
  assert.match(direct, /--host 192\.168\.1\.10 --port 3080 --no-open --trusted-host 127\.0\.0\.1:50123/)
  assert.doesNotMatch(direct, /--public-url/)

  const publicHost = buildSshStartScript({
    ...base,
    remoteConnection: { bindHost: '192.168.1.10', port: 3081, publicHost: 'dsh.lan' },
  })
  assert.match(
    publicHost,
    /--host 192\.168\.1\.10 --port 3081 --no-open --public-url 'http:\/\/dsh\.lan:3081' --trusted-host 127\.0\.0\.1:50123 dsh\.lan:3081/,
  )

  const ipv6 = buildSshStartScript({
    ...base,
    remoteConnection: { bindHost: 'fd00::10', port: 3080 },
  })
  assert.match(ipv6, /--host fd00::10 --port 3080 --no-open --trusted-host 127\.0\.0\.1:50123/)
  assert.doesNotMatch(ipv6, /--public-url/)

  const ipv6PublicHost = buildSshStartScript({
    ...base,
    remoteConnection: { bindHost: 'fd00::10', port: 3081, publicHost: '2001:db8::5' },
  })
  assert.match(
    ipv6PublicHost,
    /--host fd00::10 --port 3081 --no-open --public-url 'http:\/\/\[2001:db8::5\]:3081' --trusted-host 127\.0\.0\.1:50123 \[2001:db8::5\]:3081/,
  )
})

test('startRuntime records the remote-connection target and readRunInfo restores it', async () => {
  const paths = makePaths('/remote/remote-connection')
  const rt = makeRuntime('/remote/remote-connection')
  const transport = new FakeTransport('ssh')
  transport.files.set(paths.logFile, 'dsh web: http://dsh.lan:3080/?token=tok-remote\n')
  transport.execHandler = async (command) => {
    if (command.includes('nohup env')) return { code: 0, stdout: 'PID=2468\n', stderr: '', timedOut: false }
    if (/^kill -0 2468/.test(command)) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const target = { bindHost: '192.168.1.10', port: 3080, publicHost: 'dsh.lan' }
  const run = await startRuntime(transport, paths, rt, 50571, {
    extraEnv: {},
    remoteConnection: target,
    log: () => {},
    startupTimeoutMs: 1000,
    pollIntervalMs: 5,
    t: en,
  })
  assert.equal(run.remotePort, 3080)
  assert.deepEqual(run.remoteConnection, target)
  assert.match(transport.execCalls[0].command, /--host 192\.168\.1\.10 --port 3080/)
  assert.match(transport.execCalls[0].command, /--public-url 'http:\/\/dsh\.lan:3080'/)
  assert.deepEqual((await readRunInfo(transport, paths))?.remoteConnection, target)
})

test('Tunnel forwards local connections to the configured remote bind host', async () => {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const localPort = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  let seen
  const transport = {
    isClosed: false,
    async forwardOut(host, port) {
      seen = { host, port }
      const channel = new PassThrough()
      channel.close = () => channel.destroy()
      return channel
    },
  }
  const tunnel = new Tunnel(localPort, transport, 3080, en, '192.168.1.10')
  await tunnel.start()
  try {
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: localPort }, () => socket.end())
      socket.once('error', reject)
      socket.once('close', resolve)
    })
    for (let i = 0; i < 50 && seen === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.deepEqual(seen, { host: '192.168.1.10', port: 3080 })
    assert.equal(tunnel.targetHost, '192.168.1.10')
  } finally {
    await tunnel.close()
  }
})

test('Tunnel releases an in-distro WSL relay when the target changes or the tunnel closes', () => {
  const released = []
  const transport = {
    isClosed: false,
    releaseForward(host, port) {
      released.push({ host, port })
    },
  }
  const tunnel = new Tunnel(51515, transport, 3080, en, '192.168.1.10')
  tunnel.setRemotePort(3081, '192.168.1.10')
  tunnel.setRemotePort(3081, '192.168.1.10')
  void tunnel.close()
  assert.deepEqual(released, [
    { host: '192.168.1.10', port: 3080 },
    { host: '192.168.1.10', port: 3081 },
  ])
  assert.doesNotThrow(() => new Function(WSL_FORWARD_RELAY_SCRIPT))
})

test('setMachineConfig validates, persists and clears remote-connection settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-remote-connection-'))
  try {
    const profileDir = join(root, 'profile')
    const homeDir = join(root, 'home')
    await mkdir(profileDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    const ctx = {
      get: (name) =>
        name === 'profileContext' ? { dir: profileDir, home: homeDir, installAnchor: '' } : undefined,
    }
    const service = new RemoteWorkspaceService(ctx)
    const machine = service.addManualMachine({ name: 'Box', host: '10.0.0.5', port: 22, user: 'alice' }, en)
    const remoteConnection = { enabled: true, bindHost: '192.168.1.10', publicHost: 'dsh.lan', port: 3081 }
    const updated = service.setMachineConfig(machine.id, { remoteConnection }, en)
    assert.deepEqual(updated.remoteConnection, remoteConnection)
    const stored = JSON.parse(
      await readFile(join(profileDir, 'data', 'dsh-remote-workspace', 'machine-config.json'), 'utf8'),
    )
    assert.deepEqual(stored[machine.id].remoteConnection, remoteConnection)

    const reloaded = new RemoteWorkspaceService(ctx)
    assert.deepEqual(reloaded.listMachines().find((item) => item.id === machine.id)?.remoteConnection, remoteConnection)
    assert.throws(
      () => reloaded.setMachineConfig(machine.id, { remoteConnection: { enabled: true, bindHost: '127.0.0.1' } }, en),
      /loopback/i,
    )
    assert.throws(
      () => reloaded.setMachineConfig(machine.id, { remoteConnection: { enabled: true, bindHost: '192.168.1.10', port: 70000 } }, en),
      /1 and 65535/,
    )

    const cleared = reloaded.setMachineConfig(machine.id, { remoteConnection: { enabled: false } }, en)
    assert.equal(cleared.remoteConnection, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('addManualMachine accepts remote-connection settings at creation and rejects invalid values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-remote-connection-add-'))
  try {
    const profileDir = join(root, 'profile')
    const homeDir = join(root, 'home')
    await mkdir(profileDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    const service = new RemoteWorkspaceService({
      get: (name) =>
        name === 'profileContext' ? { dir: profileDir, home: homeDir, installAnchor: '' } : undefined,
    })
    const remoteConnection = { enabled: true, bindHost: '192.168.1.20', publicHost: 'dsh.lan', port: 3090 }
    const created = service.addManualMachine(
      { name: 'New Box', host: '10.0.0.6', port: 22, user: 'bob', remoteConnection },
      en,
    )
    assert.deepEqual(created.remoteConnection, remoteConnection)
    const stored = JSON.parse(
      await readFile(join(profileDir, 'data', 'dsh-remote-workspace', 'machine-config.json'), 'utf8'),
    )
    assert.deepEqual(stored[created.id].remoteConnection, remoteConnection)
    assert.throws(
      () =>
        service.addManualMachine(
          {
            host: '10.0.0.7',
            port: 22,
            user: 'bob',
            remoteConnection: { enabled: true, bindHost: '127.0.0.1' },
          },
          en,
        ),
      /loopback/i,
    )
    assert.equal(service.listMachines().some((item) => item.host === '10.0.0.7'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reading interfaces while disconnected opens one temporary SSH transport and closes it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-remote-addresses-temp-ssh-'))
  try {
    const profileDir = join(root, 'profile')
    const homeDir = join(root, 'home')
    await mkdir(profileDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    const ctx = {
      get: (name) =>
        name === 'profileContext' ? { dir: profileDir, home: homeDir, installAnchor: '' } : undefined,
    }
    const service = new RemoteWorkspaceService(ctx)
    const machine = service.addManualMachine({ name: 'Box', host: '10.0.0.5', port: 22, user: 'alice' }, en)
    let opened = 0
    let ended = 0
    service.connectTransport = async () => {
      opened += 1
      return {
        kind: 'ssh',
        isClosed: false,
        async runCommand(command) {
          assert.match(command, /ip -o addr show scope global/)
          return {
            code: 0,
            stdout: '2: eth0    inet 192.168.1.10/24 brd 192.168.1.255 scope global eth0\n',
            stderr: '',
            timedOut: false,
          }
        },
        end() {
          ended += 1
          this.isClosed = true
        },
      }
    }
    const addresses = await service.getRemoteNetworkAddresses(machine.id, en)
    assert.deepEqual(addresses, [{ name: 'eth0', address: '192.168.1.10' }])
    assert.equal(opened, 1)
    assert.equal(ended, 1)

    let draftOpened = 0
    let draftEnded = 0
    let seenTarget
    service.connectDraftTransport = async (target) => {
      draftOpened += 1
      seenTarget = target
      return {
        kind: 'ssh',
        isClosed: false,
        async runCommand() {
          return {
            code: 0,
            stdout: '3: eth1    inet 10.0.0.8/24 brd 10.0.0.255 scope global eth1\n',
            stderr: '',
            timedOut: false,
          }
        },
        end() {
          draftEnded += 1
          this.isClosed = true
        },
      }
    }
    const draft = await service.getDraftRemoteNetworkAddresses(
      { host: '10.0.0.6', port: 22, user: 'bob', password: 'one-shot-secret' },
      en,
    )
    assert.deepEqual(draft, [{ name: 'eth1', address: '10.0.0.8' }])
    assert.equal(draftOpened, 1)
    assert.equal(draftEnded, 1)
    assert.equal(seenTarget.host, '10.0.0.6')
    assert.equal(seenTarget.password, 'one-shot-secret')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
