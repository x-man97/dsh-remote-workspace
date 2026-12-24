import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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

test('addManualMachine accepts password, npm network config and credential mode in one call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-conn-add-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const created = service.addManualMachine(
      {
        name: 'Gateway',
        host: '10.0.0.5',
        port: 2222,
        user: 'alice',
        identityFile: '~/.ssh/id_custom',
        password: 'p@ss word',
        installNetwork: 'tunnel',
        npmRegistry: 'https://registry.example.com/',
        credentialMode: 'local-proxy',
      },
      t,
    )
    assert.equal(created.name, 'Gateway')
    assert.equal(created.host, '10.0.0.5')
    assert.equal(created.port, 2222)
    assert.equal(created.user, 'alice')
    assert.equal(created.identityFile, '~/.ssh/id_custom')
    assert.equal(created.installNetwork, 'tunnel')
    assert.equal(created.npmRegistry, 'https://registry.example.com/')
    assert.equal(created.credentialMode, 'local-proxy')
    assert.equal(created.hasPassword, true)
    assert.equal(Object.hasOwn(created, 'password'), false)

    const dataDir = join(root, 'profile', 'data', 'dsh-remote-workspace')
    const machinesRaw = await readFile(join(dataDir, 'machines.json'), 'utf8')
    assert.equal(machinesRaw.includes('p@ss word'), false, 'password must not be stored in machines.json')
    const secretsPath = join(dataDir, 'machine-secrets.json')
    const secrets = JSON.parse(await readFile(secretsPath, 'utf8'))
    assert.equal(secrets[created.id].password, 'p@ss word')
    const secretsMode = (await stat(secretsPath)).mode & 0o777
    assert.equal(secretsMode, 0o600)

    const state = await service.getStateView('en')
    assert.equal(JSON.stringify(state).includes('p@ss word'), false, 'state view must not leak the password')
    assert.equal(state.machines.find((item) => item.id === created.id)?.hasPassword, true)

    // Invalid config input is rejected before a machine is created.
    const before = service.listMachines().length
    assert.throws(
      () =>
        service.addManualMachine(
          { host: '10.0.0.6', port: 22, user: 'bob', npmRegistry: 'not a url' },
          t,
        ),
      /registry/i,
    )
    assert.equal(service.listMachines().length, before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('per-machine node download mirror is validated, persisted and clearable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-conn-mirror-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const created = service.addManualMachine(
      {
        host: '10.0.0.8',
        port: 22,
        user: 'carol',
        nodeMirror: 'https://mirror.example.com/node/',
      },
      t,
    )
    assert.equal(created.nodeMirror, 'https://mirror.example.com/node/')

    const before = service.listMachines().length
    assert.throws(
      () => service.addManualMachine({ host: '10.0.0.9', port: 22, user: 'dave', nodeMirror: 'not a url' }, t),
      /Node download source/,
    )
    assert.throws(
      () =>
        service.addManualMachine(
          { host: '10.0.0.9', port: 22, user: 'dave', nodeMirror: 'ftp://mirror.example.com/dist' },
          t,
        ),
      /http\(s\)/,
    )
    assert.equal(service.listMachines().length, before, 'invalid mirror input must not create a machine')

    const updated = service.setMachineConfig(created.id, { nodeMirror: 'https://mirror2.example.com/dist' }, t)
    assert.equal(updated.nodeMirror, 'https://mirror2.example.com/dist')
    const reloaded = serviceFor(root)
    assert.equal(
      reloaded.listMachines().find((item) => item.id === created.id)?.nodeMirror,
      'https://mirror2.example.com/dist',
    )

    const cleared = reloaded.setMachineConfig(created.id, { nodeMirror: '' }, t)
    assert.equal(cleared.nodeMirror, undefined)
    const configs = JSON.parse(
      await readFile(join(root, 'profile', 'data', 'dsh-remote-workspace', 'machine-config.json'), 'utf8'),
    )
    assert.equal(configs[created.id].nodeMirror, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('per-machine keep-running-runtime option is validated, persisted and clearable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-conn-keep-running-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const created = service.addManualMachine(
      { host: '10.0.0.12', port: 22, user: 'grace', keepRunningRuntime: true },
      t,
    )
    assert.equal(created.keepRunningRuntime, true)
    assert.equal(serviceFor(root).listMachines().find((item) => item.id === created.id)?.keepRunningRuntime, true)
    const defaulted = service.addManualMachine({ host: '10.0.0.14', port: 22, user: 'ivan' }, t)
    assert.equal(defaulted.keepRunningRuntime, undefined, 'keepRunningRuntime is off by default')

    assert.throws(
      () => service.addManualMachine({ host: '10.0.0.13', port: 22, user: 'heidi', keepRunningRuntime: 'yes' }, t),
      /true or false/,
    )
    assert.throws(() => service.setMachineConfig(created.id, { keepRunningRuntime: 1 }, t), /true or false/)

    const cleared = service.setMachineConfig(created.id, { keepRunningRuntime: false }, t)
    assert.equal(cleared.keepRunningRuntime, undefined)
    const configs = JSON.parse(
      await readFile(join(root, 'profile', 'data', 'dsh-remote-workspace', 'machine-config.json'), 'utf8'),
    )
    assert.equal(configs[created.id].keepRunningRuntime, undefined)
    assert.equal(serviceFor(root).listMachines().find((item) => item.id === created.id)?.keepRunningRuntime, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('per-machine custom environment variables are validated, persisted and clearable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-conn-env-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const created = service.addManualMachine(
      {
        host: '10.0.0.10',
        port: 22,
        user: 'erin',
        envVars: { NODE_OPTIONS: '--report-exclude-network', FOO: 'bar baz' },
      },
      t,
    )
    assert.deepEqual(created.envVars, { NODE_OPTIONS: '--report-exclude-network', FOO: 'bar baz' })

    assert.throws(
      () => service.addManualMachine({ host: '10.0.0.11', port: 22, user: 'frank', envVars: { '1BAD': 'x' } }, t),
      /Invalid environment variable name/,
    )
    assert.throws(
      () => service.setMachineConfig(created.id, { envVars: { DSH_HOME: '/tmp/elsewhere' } }, t),
      /managed by the plugin/,
    )
    assert.throws(
      () => service.setMachineConfig(created.id, { envVars: { GOOD: 42 } }, t),
      /must be a string/,
    )
    assert.throws(
      () => service.setMachineConfig(created.id, { envVars: 'NODE_OPTIONS=x' }, t),
      /key → string value object/,
    )

    const updated = service.setMachineConfig(created.id, { envVars: { NODE_OPTIONS: '--max-old-space-size=4096' } }, t)
    assert.deepEqual(updated.envVars, { NODE_OPTIONS: '--max-old-space-size=4096' })
    const reloaded = serviceFor(root)
    assert.deepEqual(reloaded.listMachines().find((item) => item.id === created.id)?.envVars, {
      NODE_OPTIONS: '--max-old-space-size=4096',
    })

    const cleared = reloaded.setMachineConfig(created.id, { envVars: {} }, t)
    assert.equal(cleared.envVars, undefined)
    const configs = JSON.parse(
      await readFile(join(root, 'profile', 'data', 'dsh-remote-workspace', 'machine-config.json'), 'utf8'),
    )
    assert.equal(configs[created.id].envVars, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('credential status distinguishes local-env (API key only) from local-proxy (account sign-in usable)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-cred-status-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    await writeFile(
      join(root, 'home', '.credentials.yaml'),
      `version: 1
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: dsh-account-token
      issuer: https://platform.deepseek.com
`,
    )
    const service = serviceFor(root)
    const localEnv = service.getCredentialStatus(t, 'local-env')
    assert.equal(localEnv.available, false, 'local-env cannot use the account sign-in token')
    assert.equal(localEnv.accountAvailable, true)
    const localProxy = service.getCredentialStatus(t, 'local-proxy')
    assert.equal(localProxy.available, true)
    assert.equal(localProxy.kind, 'account')
    assert.match(localProxy.source ?? '', /account sign-in/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateMachineConnection edits manual host fields and write-only password', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-conn-edit-'))
  const t = createTranslator('en')
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const service = serviceFor(root)
    const created = service.addManualMachine(
      { name: 'Box', host: '10.0.0.1', port: 22, user: 'alice', identityFile: '~/.ssh/id_a', password: 'old-pw' },
      t,
    )
    const updated = service.updateMachineConnection(
      created.id,
      { name: 'Box Renamed', host: '10.0.0.2', port: 2200, user: 'bob', identityFile: '' },
      t,
    )
    assert.equal(updated.name, 'Box Renamed')
    assert.equal(updated.host, '10.0.0.2')
    assert.equal(updated.port, 2200)
    assert.equal(updated.user, 'bob')
    assert.equal(updated.identityFile, undefined)
    assert.equal(updated.hasPassword, true, 'omitted password keeps the saved password')

    // New password replaces the old one; empty string clears it.
    service.updateMachineConnection(created.id, { password: 'n3w p@ss' }, t)
    const secretsPath = join(root, 'profile', 'data', 'dsh-remote-workspace', 'machine-secrets.json')
    assert.equal(JSON.parse(await readFile(secretsPath, 'utf8'))[created.id].password, 'n3w p@ss')
    const cleared = service.updateMachineConnection(created.id, { password: '' }, t)
    assert.equal(cleared.hasPassword, undefined)
    assert.equal(await readFile(secretsPath, 'utf8').then((raw) => JSON.parse(raw)[created.id]), undefined)

    assert.throws(() => service.updateMachineConnection(created.id, { port: 70000 }, t), /Port/)
    assert.throws(() => service.updateMachineConnection(created.id, { host: 'bad host' }, t), /Host/)
    assert.throws(() => service.updateMachineConnection(created.id, { user: ' ' }, t), /Username/)
    assert.throws(() => service.updateMachineConnection(created.id, { name: '  ' }, t), /name/)

    // Password secret is cleaned up when the manual machine is removed.
    service.updateMachineConnection(created.id, { password: 'to-delete' }, t)
    service.removeManualMachine(created.id, t)
    assert.deepEqual(await readFile(secretsPath, 'utf8').then((raw) => JSON.parse(raw)), {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'updateMachineConnection stores local overrides for ~/.ssh/config hosts',
  { skip: process.platform === 'win32' ? 'os.homedir() ignores HOME on Windows' : false },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'drw-conn-sshcfg-'))
    const t = createTranslator('en')
    const previousHome = process.env.HOME
    try {
      const fakeHome = join(root, 'fakehome')
      await mkdir(join(fakeHome, '.ssh'), { recursive: true })
      await writeFile(
        join(fakeHome, '.ssh', 'config'),
        'Host devbox\n  HostName 10.1.0.5\n  User alice\n  Port 22\n',
      )
      await mkdir(join(root, 'profile'), { recursive: true })
      await mkdir(join(root, 'home'), { recursive: true })
      process.env.HOME = fakeHome
      const service = serviceFor(root)
      const base = service.listMachines().find((item) => item.id === 'ssh:devbox')
      assert.ok(base !== undefined, 'ssh config host should be discovered')
      assert.equal(base.host, '10.1.0.5')
      assert.equal(base.user, 'alice')
      assert.equal(base.port, 22)
      assert.equal(base.hasPassword, undefined)

      const updated = service.updateMachineConnection(
        'ssh:devbox',
        { name: 'Dev Box', host: '10.1.0.9', port: 2201, user: 'bob', password: 'ssh-pw' },
        t,
      )
      assert.equal(updated.name, 'Dev Box')
      assert.equal(updated.host, '10.1.0.9')
      assert.equal(updated.port, 2201)
      assert.equal(updated.user, 'bob')
      assert.equal(updated.source, 'ssh-config')
      assert.equal(updated.hasPassword, true)

      const dataDir = join(root, 'profile', 'data', 'dsh-remote-workspace')
      const overrides = JSON.parse(await readFile(join(dataDir, 'host-overrides.json'), 'utf8'))
      assert.deepEqual(overrides['ssh:devbox'], {
        name: 'Dev Box',
        host: '10.1.0.9',
        port: 2201,
        user: 'bob',
      })
      const store = createLocalStore(dataDir)
      assert.deepEqual(store.machines.load(), [], 'ssh-config overrides must not create manual machines')
      assert.deepEqual(store.hiddenHosts.load(), [])

      // Overrides persist across service instances; ssh config file is untouched.
      const reloaded = serviceFor(root)
      const persisted = reloaded.listMachines().find((item) => item.id === 'ssh:devbox')
      assert.equal(persisted?.host, '10.1.0.9')
      assert.equal(persisted?.user, 'bob')
      assert.equal(persisted?.hasPassword, true)
      const sshConfigText = await readFile(join(fakeHome, '.ssh', 'config'), 'utf8')
      assert.match(sshConfigText, /HostName 10\.1\.0\.5/)

      // Clearing the password works for ssh-config hosts too.
      const cleared = reloaded.updateMachineConnection('ssh:devbox', { password: '' }, t)
      assert.equal(cleared.hasPassword, undefined)
      assert.deepEqual(createLocalStore(dataDir).machineSecrets.load(), {})
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('service reads fixed provider endpoints from the live DSH catalog for local-proxy mode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-catalog-defaults-'))
  try {
    await mkdir(join(root, 'profile'), { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    const providerId = 'qwen-token-plan-individual-cn'
    const defaultBaseURL = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
    const ctx = {
      get: (name) => {
        if (name === 'profileContext') {
          return { dir: join(root, 'profile'), home: join(root, 'home'), installAnchor: '' }
        }
        if (name === 'llm') {
          return {
            listConfigurableProviders: () => [
              { provider: providerId, defaultBaseURL },
              { provider: 'custom-without-fixed-endpoint', defaultBaseURL: '' },
            ],
          }
        }
        return undefined
      },
    }
    const service = new RemoteWorkspaceService(ctx)
    const defaults = service.localModelProviderDefaults()
    assert.deepEqual(defaults, { [providerId]: defaultBaseURL })

    const providers = [
      { id: providerId, config: { apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY' } },
      { id: 'custom-without-fixed-endpoint', config: { apiKeyEnv: 'CUSTOM_KEY' } },
    ]
    const env = service.modelProviderEnv('local-proxy', 'machine-1', providers, defaults)
    assert.deepEqual(Object.keys(env), ['QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY'])
    assert.match(env.QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY, /^drw-placeholder-[0-9a-f]{24}$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
