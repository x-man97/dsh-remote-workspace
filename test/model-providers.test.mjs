import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDocument } from 'yaml'

import {
  resolveLocalCredentialValue,
  resolveLocalDeepSeekAccount,
  resolveLocalDeepSeekCredential,
} from '../lib/host/credential/local-credentials.js'
import { LocalCredentialProxy } from '../lib/host/credential/proxy.js'
import { createTranslator } from '../lib/host/i18n.js'
import {
  localEnvProviderEnv,
  modelProviderBaseUrl,
  modelProviderDefaultBaseUrls,
  proxyProviderEnv,
  readLocalDefaultModel,
  readLocalModelProviders,
  syncRemoteModelProviders,
} from '../lib/host/model-providers.js'
import { FakeTransport, makePaths } from './helpers.mjs'

const en = createTranslator('en')

function parseYaml(text) {
  const doc = parseDocument(text)
  assert.equal(doc.errors.length, 0, `invalid YAML: ${text}`)
  return doc.toJS()
}

test('readLocalModelProviders merges profile providers and home deployment provider rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-providers-read-'))
  try {
    const profilePatch = join(root, 'profile-patch.yml')
    const homePatch = join(root, 'home-patch.yml')
    await writeFile(
      profilePatch,
      `- id: agent-default-model
  config:
    provider: my-gateway
    model: m1
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        displayName: My Gateway
        apiKeyEnv: MY_GATEWAY_KEY
        api: openai-completions
        baseURL: https://gateway.example/v1
        models:
          - id: m1
      team:
        api: anthropic-messages
        baseURL: https://team.example
        apiKeyEnv: TEAM_KEY
        models:
          - id: t1
- id: sandbox-policy
  config:
    mode: !!js process.env.MODE ?? 'workspace-write'
`,
    )
    await writeFile(
      homePatch,
      `- insert:
    - id: llm-pi-ai-team
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: team
        displayName: Team Deploy
        api: anthropic-messages
        baseURL: https://deploy.example
        apiKeyEnv: DEPLOY_TEAM_KEY
        models:
          - id: t2
`,
    )
    const providers = readLocalModelProviders(profilePatch, homePatch)
    assert.deepEqual(
      providers.map((item) => item.id),
      ['my-gateway', 'team'],
    )
    const gateway = providers.find((item) => item.id === 'my-gateway')
    assert.equal(gateway.config.displayName, 'My Gateway')
    assert.equal(gateway.config.baseURL, 'https://gateway.example/v1')
    assert.deepEqual(gateway.config.models, [{ id: 'm1' }])
    const team = providers.find((item) => item.id === 'team')
    assert.equal(team.config.displayName, 'Team Deploy')
    assert.equal(team.config.baseURL, 'https://deploy.example')
    assert.equal(team.config.apiKeyEnv, 'DEPLOY_TEAM_KEY')
    assert.equal(Object.hasOwn(team.config, 'provider'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readLocalModelProviders tolerates missing or broken patch files', async () => {
  assert.deepEqual(readLocalModelProviders('/nonexistent/profile.yml', '/nonexistent/home.yml'), [])
  const root = await mkdtemp(join(tmpdir(), 'drw-providers-broken-'))
  try {
    const broken = join(root, 'broken.yml')
    await writeFile(broken, '- id: llm-pi-ai\n  config: [unclosed\n')
    assert.deepEqual(readLocalModelProviders(broken), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('built-in provider defaults supply fixed endpoints without overriding an explicit baseURL', () => {
  const defaults = modelProviderDefaultBaseUrls([
    {
      provider: 'qwen-token-plan-individual-cn',
      displayName: 'Qwen Token Plan Individual CN',
      defaultBaseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/',
    },
    { provider: 'azure', defaultBaseURL: '' },
    { provider: 'no-endpoint' },
    { provider: 'bad-endpoint', defaultBaseURL: 'ftp://example.com/v1' },
    { provider: '', defaultBaseURL: 'https://empty-id.example/v1' },
    null,
  ])
  assert.deepEqual(defaults, {
    'qwen-token-plan-individual-cn': 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  })
  assert.equal(
    modelProviderBaseUrl({}, defaults['qwen-token-plan-individual-cn']),
    'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  )
  assert.equal(
    modelProviderBaseUrl(
      { baseURL: 'https://gateway.example/v1/' },
      defaults['qwen-token-plan-individual-cn'],
    ),
    'https://gateway.example/v1',
  )
  // An explicitly declared but invalid URL must surface as unproxyable rather than silently
  // redirecting to the catalog endpoint. Leave an empty field to opt into the fixed default.
  assert.equal(modelProviderBaseUrl({ baseURL: 'not a url' }, 'https://catalog.example/v1'), undefined)
  assert.equal(modelProviderBaseUrl({ baseURL: '' }, 'https://catalog.example/v1'), 'https://catalog.example/v1')
  assert.equal(modelProviderBaseUrl({}, 'not a url'), undefined)
})

test('provider environment helpers resolve local credentials, placeholders and skip unproxyable providers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-providers-env-'))
  const envKey = 'DRW_TEST_THIRD_PARTY_ENV_KEY'
  const shadowedKey = 'DRW_TEST_THIRD_PARTY_SHADOW_KEY'
  try {
    const localHome = join(root, 'home')
    await mkdir(localHome, { recursive: true })
    await writeFile(
      join(localHome, '.credentials.yaml'),
      `version: 1
refs:
  GW_FILE_KEY: sk-file
  GW_BUILTIN_KEY: sk-builtin
  ${shadowedKey}: sk-file-wins
`,
    )
    await writeFile(join(localHome, '.env'), 'GW_DOTENV_KEY=sk-dotenv\n')
    process.env[envKey] = 'sk-env'
    process.env[shadowedKey] = 'sk-env-loses'
    process.env.GW_DOTENV_KEY = 'sk-env-wins-over-dotenv'
    assert.deepEqual(resolveLocalCredentialValue(localHome, 'GW_FILE_KEY'), {
      kind: 'api-key',
      value: 'sk-file',
      source: 'credentials-file',
    })
    assert.deepEqual(resolveLocalCredentialValue(localHome, envKey), {
      kind: 'api-key',
      value: 'sk-env',
      source: 'env',
    })
    delete process.env.GW_DOTENV_KEY
    assert.deepEqual(resolveLocalCredentialValue(localHome, 'GW_DOTENV_KEY'), {
      kind: 'api-key',
      value: 'sk-dotenv',
      source: 'dotenv',
    })
    assert.equal(resolveLocalCredentialValue(localHome, 'GW_DOTENV_IGNORED'), undefined)
    assert.equal(resolveLocalCredentialValue(localHome, '   '), undefined)

    const providers = [
      { id: 'gw-file', config: { api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'GW_FILE_KEY' } },
      { id: 'gw-env', config: { api: 'openai-completions', baseURL: 'https://env.example/v1', apiKeyEnv: envKey } },
      { id: 'gw-dotenv', config: { api: 'openai-completions', baseURL: 'https://dot.example/v1', apiKeyEnv: 'GW_DOTENV_KEY' } },
      { id: 'gw-shadow', config: { api: 'openai-completions', baseURL: 'https://shadow.example/v1', apiKeyEnv: shadowedKey } },
      { id: 'gw-builtin', config: { apiKeyEnv: 'GW_BUILTIN_KEY' } },
      { id: 'gw-nobase', config: { apiKeyEnv: 'GW_FILE_KEY' } },
      { id: 'gw-nokey', config: { api: 'openai-completions', baseURL: 'https://nokey.example/v1' } },
    ]
    const localEnv = localEnvProviderEnv(providers, localHome)
    assert.deepEqual(localEnv, {
      GW_FILE_KEY: 'sk-file',
      GW_BUILTIN_KEY: 'sk-builtin',
      [envKey]: 'sk-env',
      GW_DOTENV_KEY: 'sk-dotenv',
      [shadowedKey]: 'sk-file-wins',
    })
    const proxyEnv = proxyProviderEnv(providers, 'drw-placeholder-xyz', {
      'gw-builtin': 'https://builtin.example/v1',
    })
    assert.deepEqual(proxyEnv, {
      GW_FILE_KEY: 'drw-placeholder-xyz',
      GW_BUILTIN_KEY: 'drw-placeholder-xyz',
      [envKey]: 'drw-placeholder-xyz',
      GW_DOTENV_KEY: 'drw-placeholder-xyz',
      [shadowedKey]: 'drw-placeholder-xyz',
    })
  } finally {
    delete process.env[envKey]
    delete process.env[shadowedKey]
    delete process.env.GW_DOTENV_KEY
    await rm(root, { recursive: true, force: true })
  }
})

test('syncRemoteModelProviders injects, proxies, is idempotent and restores remote providers', async () => {
  const paths = makePaths('/remote/root')
  const patchPath = '/remote/root/home/profiles/remote/cordis.patch.yml'
  const statePath = '/remote/root/run/model-providers.json'
  const provider = {
    id: 'gw',
    config: {
      displayName: 'GW',
      api: 'openai-completions',
      baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'GW_KEY',
      models: [{ id: 'm1' }],
    },
  }
  const noBase = { id: 'local-nobase', config: { apiKeyEnv: 'NOBASE_KEY' } }

  // 1) Fresh inject (local-env)
  let transport = new FakeTransport('ssh')
  let logs = []
  let result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-env',
    providers: [provider],
    log: (line) => logs.push(line),
    t: en,
  })
  assert.equal(result.changed, true)
  assert.deepEqual(result.injected, ['gw'])
  assert.deepEqual(result.proxied, [])
  assert.match(logs.join('\n'), /injected 1 provider config/)
  const injectedRow = parseYaml(transport.files.get(patchPath))
  assert.equal(injectedRow.length, 1)
  assert.equal(injectedRow[0].id, 'llm-pi-ai')
  assert.equal(injectedRow[0].config.providers.gw.baseURL, 'https://gateway.example/v1')
  assert.equal(injectedRow[0].config.providers.gw.apiKeyEnv, 'GW_KEY')
  assert.deepEqual(JSON.parse(transport.files.get(statePath)), { injected: { gw: null } })
  for (const write of transport.writes) assert.equal(write.mode, 0o600)

  // 2) Idempotent second sync
  const writesBefore = transport.writes.length
  logs = []
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-env',
    providers: [provider],
    log: (line) => logs.push(line),
    t: en,
  })
  assert.equal(result.changed, false)
  assert.equal(transport.writes.length, writesBefore)

  // 3) Switch to local-proxy: baseURL rewritten to the local proxy path
  logs = []
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [provider, noBase],
    proxyOrigin: 'http://127.0.0.1:40000',
    log: (line) => logs.push(line),
    t: en,
  })
  assert.equal(result.changed, true)
  assert.deepEqual(result.proxied, ['gw'])
  assert.deepEqual(result.skipped, ['local-nobase'])
  assert.match(logs.join('\n'), /exposed to the remote through the local credential proxy/)
  assert.match(logs.join('\n'), /skipped 1 provider\(s\) without baseURL/)
  const proxiedRow = parseYaml(transport.files.get(patchPath))
  assert.equal(proxiedRow[0].config.providers.gw.baseURL, 'http://127.0.0.1:40000/providers/gw')
  assert.equal(Object.hasOwn(proxiedRow[0].config.providers, 'local-nobase'), false)
  assert.deepEqual(JSON.parse(transport.files.get(statePath)), { injected: { gw: null } })

  // 4) Remote-native restores/removes injected providers
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'remote-native',
    providers: [provider],
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, true)
  assert.equal(result.restored, true)
  assert.equal(transport.files.has(statePath), false)
  const restoredRow = parseYaml(transport.files.get(patchPath))
  assert.deepEqual(restoredRow[0].config.providers, {})

  // 5) Nothing left to do stays untouched
  const writesAfterRestore = transport.writes.length
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'remote-native',
    providers: [provider],
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, false)
  assert.equal(transport.writes.length, writesAfterRestore)

  // 6) Remote's own providers are preserved and restored after proxy injection
  transport = new FakeTransport('ssh')
  transport.files.set(
    patchPath,
    `- id: some-plugin
  config:
    foo: bar
- id: llm-pi-ai
  config:
    providers:
      gw:
        api: openai-completions
        baseURL: https://remote-own.example/v1
        apiKeyEnv: REMOTE_GW_KEY
        models:
          - id: remote-m
      remote-only:
        api: openai-completions
        baseURL: https://remote-only.example/v1
        models:
          - id: r
`,
  )
  logs = []
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [provider],
    proxyOrigin: 'http://127.0.0.1:40000',
    log: (line) => logs.push(line),
    t: en,
  })
  assert.equal(result.changed, true)
  const merged = parseYaml(transport.files.get(patchPath))
  assert.equal(merged.length, 2)
  assert.equal(merged[0].id, 'some-plugin')
  assert.equal(merged[0].config.foo, 'bar')
  const mergedProviders = merged[1].config.providers
  assert.equal(mergedProviders.gw.baseURL, 'http://127.0.0.1:40000/providers/gw')
  assert.equal(mergedProviders['remote-only'].baseURL, 'https://remote-only.example/v1')
  assert.equal(JSON.parse(transport.files.get(statePath)).injected.gw.baseURL, 'https://remote-own.example/v1')

  // unchanged local config => no restart
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [provider],
    proxyOrigin: 'http://127.0.0.1:40000',
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, false)

  // remote-native restores the remote's own gw provider and keeps remote-only
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'remote-native',
    providers: [provider],
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, true)
  assert.equal(result.restored, true)
  const restored = parseYaml(transport.files.get(patchPath))
  assert.equal(restored[1].config.providers.gw.baseURL, 'https://remote-own.example/v1')
  assert.equal(restored[1].config.providers.gw.apiKeyEnv, 'REMOTE_GW_KEY')
  assert.equal(restored[1].config.providers['remote-only'].baseURL, 'https://remote-only.example/v1')
  assert.equal(transport.files.has(statePath), false)
})

test('syncRemoteModelProviders proxies built-in catalog routes whose baseURL comes from the catalog default', async () => {
  const paths = makePaths('/remote/root')
  const patchPath = '/remote/root/home/profiles/remote/cordis.patch.yml'
  const statePath = '/remote/root/run/model-providers.json'
  const transport = new FakeTransport('ssh')
  const providerId = 'qwen-token-plan-individual-cn'
  const provider = {
    id: providerId,
    config: {
      apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
      models: [{ id: 'deepseek-v4.1-flash-1214', input: ['text', 'image'] }],
    },
  }
  const providerDefaultBaseUrls = {
    [providerId]: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  }
  const logs = []
  let result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [provider],
    proxyOrigin: 'http://127.0.0.1:40000',
    providerDefaultBaseUrls,
    log: (line) => logs.push(line),
    t: en,
  })
  assert.equal(result.changed, true)
  assert.deepEqual(result.proxied, [providerId])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.injected, [])
  const row = parseYaml(transport.files.get(patchPath))
  assert.equal(
    row[0].config.providers[providerId].baseURL,
    `http://127.0.0.1:40000/providers/${providerId}`,
  )
  assert.equal(Object.hasOwn(row[0].config.providers[providerId], 'api'), false)
  assert.deepEqual(row[0].config.providers[providerId].models, provider.config.models)
  assert.match(logs.join('\n'), /exposed to the remote through the local credential proxy/)
  assert.doesNotMatch(logs.join('\n'), /without baseURL/)
  assert.deepEqual(JSON.parse(transport.files.get(statePath)), { injected: { [providerId]: null } })

  const writesBefore = transport.writes.length
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [provider],
    proxyOrigin: 'http://127.0.0.1:40000',
    providerDefaultBaseUrls,
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, false)
  assert.equal(transport.writes.length, writesBefore)
})

test('readLocalDefaultModel prefers the home deployment row and tolerates missing files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-default-model-'))
  try {
    const profilePatch = join(root, 'profile.yml')
    const homePatch = join(root, 'home.yml')
    await writeFile(
      profilePatch,
      `- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: high
`,
    )
    assert.deepEqual(readLocalDefaultModel(profilePatch), {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    })
    await writeFile(
      homePatch,
      `- id: agent-default-model
  config:
    provider: deepseek-account
    model: deepseek-flash
    reasoningEffort: max
`,
    )
    assert.deepEqual(readLocalDefaultModel(profilePatch, homePatch), {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'max',
    })
    assert.deepEqual(readLocalDefaultModel('/nonexistent/profile.yml', '/nonexistent/home.yml'), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('syncRemoteModelProviders mirrors the local default model with account-route mapping and restores it', async () => {
  const paths = makePaths('/remote/root')
  const patchPath = '/remote/root/home/profiles/remote/cordis.patch.yml'
  const statePath = '/remote/root/run/model-providers.json'
  const transport = new FakeTransport('ssh')
  const localDefault = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  const logs = []
  const log = (line) => logs.push(line)

  // 1) Fresh injection: provider mapped to the credential-holding remote route.
  let result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [],
    defaultModel: localDefault,
    // no providers; proxyOrigin is not needed for the default model row
    log,
    t: en,
  })
  assert.equal(result.changed, true)
  let doc = parseYaml(transport.files.get(patchPath))
  assert.equal(doc.length, 1)
  assert.equal(doc[0].id, 'agent-default-model')
  assert.deepEqual(doc[0].config, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
  })
  assert.deepEqual(JSON.parse(transport.files.get(statePath)), {
    injected: {},
    defaultModel: { config: null },
  })
  assert.match(logs.join('\n'), /Default model: synced to deepseek-official\/deepseek-flash \(reasoning effort max\)/)

  // 2) Idempotent second sync.
  const writesBefore = transport.writes.length
  logs.length = 0
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [],
    defaultModel: localDefault,
    log,
    t: en,
  })
  assert.equal(result.changed, false)
  assert.equal(transport.writes.length, writesBefore)

  // 3) remote-native restores the remote's own state (no row before injection).
  logs.length = 0
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'remote-native',
    providers: [],
    defaultModel: localDefault,
    log,
    t: en,
  })
  assert.equal(result.changed, true)
  doc = parseYaml(transport.files.get(patchPath))
  assert.deepEqual(doc, [])
  assert.equal(transport.files.has(statePath), false)
  assert.match(logs.join('\n'), /Default model: restored/)

  // 4) A remote profile with its own selection is preserved and restored afterwards.
  const remoteOwn = `- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-v4-pro
`
  transport.files.set(patchPath, remoteOwn)
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'local-proxy',
    providers: [],
    defaultModel: localDefault,
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, true)
  doc = parseYaml(transport.files.get(patchPath))
  assert.equal(doc[0].config.model, 'deepseek-flash')
  assert.deepEqual(JSON.parse(transport.files.get(statePath)).defaultModel, {
    config: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  })
  result = await syncRemoteModelProviders(transport, paths, {
    mode: 'remote-native',
    providers: [],
    log: () => {},
    t: en,
  })
  assert.equal(result.changed, true)
  doc = parseYaml(transport.files.get(patchPath))
  assert.deepEqual(doc[0].config, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
})

test('resolveLocalDeepSeekCredential falls back to the local account sign-in and honors preference', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-account-cred-'))
  const localHome = join(root, 'home')
  try {
    await mkdir(localHome, { recursive: true })
    assert.equal(resolveLocalDeepSeekAccount(localHome), undefined)
    assert.equal(resolveLocalDeepSeekCredential(localHome), undefined)

    // Account-only sign-in (matching the local DSH desktop credentials file).
    await writeFile(
      join(localHome, '.credentials.yaml'),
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
    assert.deepEqual(resolveLocalDeepSeekAccount(localHome), {
      token: 'dsh-account-token',
      issuer: 'https://platform.deepseek.com',
    })
    assert.deepEqual(resolveLocalDeepSeekCredential(localHome, { clientVersion: '0.3.0-rc.3' }), {
      kind: 'account',
      headers: {
        'x-dsh-auth-token': 'dsh-account-token',
        'x-client-platform': 'web',
        'x-client-version': '0.3.0-rc.3',
      },
      source: 'account',
    })

    // With both stored, the preferred kind wins and the other is the fallback.
    await writeFile(
      join(localHome, '.credentials.yaml'),
      `version: 1
refs:
  DEEPSEEK_API_KEY: sk-real-key
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: dsh-account-token
      issuer: https://platform.deepseek.com
`,
    )
    assert.equal(resolveLocalDeepSeekCredential(localHome).kind, 'api-key')
    assert.deepEqual(resolveLocalDeepSeekCredential(localHome).headers, { 'x-api-key': 'sk-real-key' })
    assert.equal(resolveLocalDeepSeekCredential(localHome, { prefer: 'account' }).kind, 'account')

    // Mock tokens and loopback issuers never reach the production inference origin.
    await writeFile(
      join(localHome, '.credentials.yaml'),
      `version: 1
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: dsh_mock_token
      issuer: https://platform.deepseek.com
`,
    )
    assert.equal(resolveLocalDeepSeekAccount(localHome), undefined)
    await writeFile(
      join(localHome, '.credentials.yaml'),
      `version: 1
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: dsh-account-token
      issuer: http://localhost:8080
`,
    )
    assert.equal(resolveLocalDeepSeekAccount(localHome), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LocalCredentialProxy injects the DeepSeek account token, client identity headers and respects the local route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-account-proxy-'))
  const localHome = join(root, 'local-home')
  const profileDir = join(root, 'profile')
  const seen = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  let proxy
  let otherProxy
  try {
    await mkdir(localHome, { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamBase = `http://127.0.0.1:${upstream.address().port}`
    await writeFile(
      join(localHome, '.credentials.yaml'),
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
    await writeFile(join(localHome, '.env'), `DEEPSEEK_BASE_URL=${upstreamBase}/anthropic\n`)
    // Local default model uses the account route: the account token should win over the fallback.
    await writeFile(
      join(profileDir, 'cordis.patch.yml'),
      `- id: agent-default-model
  config:
    provider: deepseek-account
    model: deepseek-flash
    reasoningEffort: max
`,
    )
    proxy = new LocalCredentialProxy(localHome, en, profileDir, {
      dshVersion: '0.3.0-rc.3',
      inferenceOrigin: upstreamBase,
    })
    await proxy.start()
    let response = await httpJsonRequest(proxy.port, '/deepseek/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': 'drw-placeholder',
        'x-dsh-auth-token': 'drw-should-be-stripped',
        'x-client-platform': 'desktop-win',
        'x-client-version': '0.0.1',
        'content-type': 'application/json',
      },
      body: '{"model":"deepseek-flash"}',
    })
    assert.equal(response.status, 200)
    let last = seen.at(-1)
    assert.equal(last.url, '/anthropic/v1/messages')
    assert.equal(last.headers['x-dsh-auth-token'], 'dsh-account-token')
    assert.equal(last.headers['x-client-platform'], 'web')
    assert.equal(last.headers['x-client-version'], '0.3.0-rc.3')
    assert.equal(last.headers['x-api-key'], undefined)
    assert.equal(last.body, '{"model":"deepseek-flash"}')

    // Account tokens never go to a non-official origin: default inferenceOrigin rejects the loopback upstream.
    otherProxy = new LocalCredentialProxy(localHome, en, profileDir, { dshVersion: '0.3.0-rc.3' })
    await otherProxy.start()
    response = await httpJsonRequest(otherProxy.port, '/deepseek/v1/messages', { method: 'POST' })
    assert.equal(response.status, 502)
    assert.match(response.json.error.message, /DeepSeek account tokens are only valid/)
    assert.equal(response.text.includes('dsh-account-token'), false)
  } finally {
    if (proxy !== undefined) await proxy.close()
    if (otherProxy !== undefined) await otherProxy.close()
    upstream.closeAllConnections?.()
    await new Promise((resolve) => upstream.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

function httpJsonRequest(port, path, options = {}) {
  const { method = 'GET', headers = {}, body = undefined } = options
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: { ...headers, ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: res.statusCode, text, json })
        })
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('LocalCredentialProxy forwards third-party providers with protocol-specific real keys and keeps DeepSeek routing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'drw-model-proxy-'))
  const localHome = join(root, 'local-home')
  const profileDir = join(root, 'profile')
  const envRef = 'DRW_TEST_PROXY_ANTHROPIC_KEY'
  const seen = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  let proxy
  try {
    await mkdir(localHome, { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamBase = `http://127.0.0.1:${upstream.address().port}`
    await writeFile(
      join(profileDir, 'cordis.patch.yml'),
      `- id: llm-pi-ai
  config:
    providers:
      gw-openai:
        api: openai-completions
        baseURL: ${upstreamBase}/v1
        apiKeyEnv: GW_OPENAI_KEY
        models:
          - id: m1
      gw-anthropic:
        api: anthropic-messages
        baseURL: ${upstreamBase}
        apiKeyEnv: ${envRef}
        models:
          - id: m2
      gw-gemini:
        api: google-generative-ai
        baseURL: ${upstreamBase}/v1beta
        apiKeyEnv: GW_GEMINI_KEY
        models:
          - id: m3
      gw-plain:
        api: openai-completions
        baseURL: ${upstreamBase}/plain
        models:
          - id: m4
      gw-missing:
        api: openai-completions
        baseURL: ${upstreamBase}/missing
        apiKeyEnv: GW_MISSING_KEY
        models:
          - id: m5
      gw-default-openai:
        apiKeyEnv: GW_OPENAI_KEY
        models:
          - id: builtin-openai
      gw-default-anthropic:
        apiKeyEnv: GW_OPENAI_KEY
        models:
          - id: builtin-anthropic
      gw-default-gemini:
        apiKeyEnv: GW_OPENAI_KEY
        models:
          - id: builtin-gemini
`,
    )
    await writeFile(
      join(localHome, '.credentials.yaml'),
      `version: 1
refs:
  GW_OPENAI_KEY: sk-openai-real
  DEEPSEEK_API_KEY: sk-deepseek-real
`,
    )
    await writeFile(
      join(localHome, '.env'),
      `GW_GEMINI_KEY=sk-gemini-dotenv
DEEPSEEK_BASE_URL=${upstreamBase}/anthropic
`,
    )
    process.env[envRef] = 'sk-anthropic-env'
    proxy = new LocalCredentialProxy(localHome, en, profileDir, {
      providerDefaultBaseUrls: {
        'gw-default-openai': `${upstreamBase}/builtin-openai`,
        'gw-default-anthropic': `${upstreamBase}/builtin-anthropic`,
        'gw-default-gemini': `${upstreamBase}/builtin-gemini`,
      },
    })
    await proxy.start()
    const port = proxy.port

    // OpenAI-compatible: Bearer real key, placeholder stripped, path/query/body forwarded
    let response = await httpJsonRequest(port, '/providers/gw-openai/chat/completions?x=1', {
      method: 'POST',
      headers: { authorization: 'Bearer drw-placeholder', 'content-type': 'application/json' },
      body: '{"a":1}',
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    let last = seen.at(-1)
    assert.equal(last.url, '/v1/chat/completions?x=1')
    assert.equal(last.method, 'POST')
    assert.equal(last.headers.authorization, 'Bearer sk-openai-real')
    assert.equal(last.body, '{"a":1}')

    // Anthropic Messages: x-api-key real key (env), authorization placeholder dropped
    response = await httpJsonRequest(port, '/providers/gw-anthropic/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'drw-placeholder', authorization: 'Bearer drw-placeholder' },
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/v1/messages')
    assert.equal(last.headers['x-api-key'], 'sk-anthropic-env')
    assert.equal(last.headers.authorization, undefined)

    // Gemini API: x-goog-api-key real key (local .env)
    response = await httpJsonRequest(port, '/providers/gw-gemini/models/gemini-pro:generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': 'drw-placeholder' },
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/v1beta/models/gemini-pro:generateContent')
    assert.equal(last.headers['x-goog-api-key'], 'sk-gemini-dotenv')

    // Built-in catalog routes declare neither baseURL nor api in the profile. The proxy uses
    // the catalog's fixed endpoint and follows the credential header the remote DSH sent.
    response = await httpJsonRequest(port, '/providers/gw-default-openai/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer drw-placeholder', 'content-type': 'application/json' },
      body: '{"b":2}',
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/builtin-openai/chat/completions')
    assert.equal(last.headers.authorization, 'Bearer sk-openai-real')
    assert.equal(last.body, '{"b":2}')

    response = await httpJsonRequest(port, '/providers/gw-default-anthropic/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'drw-placeholder', 'anthropic-version': '2023-06-01' },
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/builtin-anthropic/v1/messages')
    assert.equal(last.headers['x-api-key'], 'sk-openai-real')
    assert.equal(last.headers.authorization, undefined)
    assert.equal(last.headers['anthropic-version'], '2023-06-01')

    response = await httpJsonRequest(port, '/providers/gw-default-gemini/models/gemini-pro:generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': 'drw-placeholder' },
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/builtin-gemini/models/gemini-pro:generateContent')
    assert.equal(last.headers['x-goog-api-key'], 'sk-openai-real')
    assert.equal(last.headers.authorization, undefined)

    // Provider without apiKeyEnv: no key injected; remote placeholder auth headers are stripped
    response = await httpJsonRequest(port, '/providers/gw-plain/models', {
      headers: { authorization: 'Bearer drw-placeholder', 'x-api-key': 'drw-placeholder' },
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/plain/models')
    assert.equal(last.headers.authorization, undefined)
    assert.equal(last.headers['x-api-key'], undefined)

    // Unknown provider / missing credential errors
    response = await httpJsonRequest(port, '/providers/nope/chat/completions')
    assert.equal(response.status, 404)
    assert.equal(response.json.error.type, 'credential_proxy_error')
    assert.match(response.json.error.message, /nope/)
    response = await httpJsonRequest(port, '/providers/gw-missing/chat/completions')
    assert.equal(response.status, 502)
    assert.match(response.json.error.message, /GW_MISSING_KEY/)
    assert.equal(response.text.includes('sk-'), false)

    // DeepSeek regression: still routed under /deepseek with the real x-api-key
    response = await httpJsonRequest(port, '/deepseek/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'drw-placeholder' },
    })
    assert.equal(response.status, 200)
    last = seen.at(-1)
    assert.equal(last.url, '/anthropic/v1/messages')
    assert.equal(last.headers['x-api-key'], 'sk-deepseek-real')
    assert.ok(proxy.hits >= 5)
  } finally {
    delete process.env[envRef]
    if (proxy !== undefined) await proxy.close()
    upstream.closeAllConnections?.()
    await new Promise((resolve) => upstream.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
