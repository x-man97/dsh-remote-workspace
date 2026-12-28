import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerRemoteCommands } from '../lib/host/commands.js'
import { createTranslator } from '../lib/host/i18n.js'
import { RemoteWorkspaceService } from '../lib/host/service.js'
import { registerRemoteTools } from '../lib/host/tools.js'
import { makePaths } from './helpers.mjs'

export async function setupAgent(options = {}) {
  const { remoteState = {}, installBundle, removeBundle, sandboxMode, approval } = options
  const root = await mkdtemp(join(tmpdir(), 'drw-agent-'))
  const profileDir = join(root, 'profile')
  const homeDir = join(root, 'home')
  await mkdir(join(profileDir, 'node_modules', 'demo-a'), { recursive: true })
  await mkdir(join(profileDir, 'node_modules', 'demo-b'), { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({
      dependencies: { 'demo-a': '^2.0.0', 'demo-b': '^3.0.0' },
      dsh: { profile: { bundles: ['demo-a', 'demo-b'] } },
    }),
  )
  await writeFile(
    join(profileDir, 'node_modules', 'demo-a', 'package.json'),
    JSON.stringify({ name: 'demo-a', version: '2.0.0', description: 'Demo A' }),
  )
  await writeFile(
    join(profileDir, 'node_modules', 'demo-b', 'package.json'),
    JSON.stringify({ name: 'demo-b', version: '3.0.0', description: 'Demo B' }),
  )
  const t = createTranslator('en')
  const approvalCalls = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: profileDir, home: homeDir, installAnchor: '' }
      if (name === 'approval') {
        if (approval === undefined) return undefined
        return {
          request: async (request) => {
            approvalCalls.push(request)
            return typeof approval === 'function' ? approval(request) : approval
          },
        }
      }
      if (name === 'sandboxPolicy') {
        if (sandboxMode === undefined) return undefined
        return { resolve: () => ({ mode: sandboxMode }) }
      }
      return undefined
    },
  }
  const service = new RemoteWorkspaceService(ctx)
  const machine = service.addManualMachine(
    { name: 'Demo Box', host: '127.0.0.1', port: 22, user: 'u' },
    t,
  )
  let state = { ...remoteState }
  const calls = []
  const api = {
    async listBundles() {
      return Object.entries(state).map(([name, version]) => ({
        name,
        version,
        installed: true,
        enabled: true,
        removable: true,
        availability: 'profile',
      }))
    },
    async inspect(spec) {
      calls.push({ type: 'inspect', spec })
      const name = spec.split('@')[0]
      return { status: 'accepted', kind: 'registry', bundle: true, name, registry: null }
    },
    async installBundle(spec, callOptions) {
      calls.push({ type: 'install', spec, options: callOptions })
      if (installBundle !== undefined) {
        return installBundle(spec, callOptions, {
          calls,
          setState(next) {
            state = { ...next }
          },
        })
      }
      const [name, version] = spec.split('@')
      state[name] = version
      return { application: 'applied', changed: true, bundle: name, version }
    },
    async removeBundle(name) {
      calls.push({ type: 'remove', name })
      if (removeBundle !== undefined) return removeBundle(name, { calls })
      delete state[name]
      return { application: 'applied', changed: true, bundle: name }
    },
  }
  const paths = makePaths('/remote/demo')
  const workspaceJson = JSON.stringify({
    global: { workspaceIds: ['ws-1'] },
    tables: {
      workspaces: {
        'ws-1': {
          title: 'proj',
          defaultEnvironmentId: 'env-1',
          sessionIds: ['s1', 's2'],
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
      environments: {
        'env-1': {
          resources: [{ kind: 'dir', path: '/home/u/proj' }],
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
      },
    },
  })
  const files = new Map([[`${paths.homeDir}/storages/workspace.json`, workspaceJson]])
  const transport = {
    kind: 'ssh',
    isClosed: false,
    end() {},
    async sftp() {
      return {
        async readFile(path) {
          if (!files.has(path)) throw new Error(`ENOENT ${path}`)
          return Buffer.from(files.get(path))
        },
        async writeFile() {},
        async stat() {
          return undefined
        },
        async readdir() {
          return []
        },
        async mkdir() {},
        async unlink() {},
        async rename() {},
        async chmod() {},
        async putFile() {},
        close() {},
      }
    },
  }
  const tunnel = {
    origin: 'http://127.0.0.1:50000',
    localPort: 50000,
    async close() {},
    setRemotePort() {},
  }
  const run = {
    pid: 1,
    version: '0.4.0-rc.1',
    remotePort: 40000,
    localPort: 50000,
    launchUrl: 'http://127.0.0.1:40000/?token=tok-secret',
    token: 'tok-secret',
    startedAt: '2026-12-18T00:00:00.000Z',
  }
  service.sessions.set(machine.id, {
    status: {
      machineId: machine.id,
      state: 'connected',
      updatedAt: Date.now(),
      localPort: 50000,
      remotePort: 40000,
      runtimeVersion: '0.4.0-rc.1',
    },
    transport,
    tunnel,
    run,
    paths,
    runtime: { version: '0.4.0-rc.1' },
    api,
  })

  const toolDefinitions = []
  const toolDisposers = []
  const toolsCtx = {
    get: ctx.get,
    tools: {
      register(definition) {
        toolDefinitions.push(definition)
        const dispose = () => {
          toolDisposers.push(definition.name)
        }
        return dispose
      },
    },
  }
  const commandDefinitions = []
  let commandDisposeCount = 0
  const commandsCtx = {
    get: ctx.get,
    commands: {
      register(definition) {
        commandDefinitions.push(definition)
        return () => {
          commandDisposeCount += 1
        }
      },
    },
  }

  return {
    root,
    profileDir,
    homeDir,
    service,
    t,
    machine,
    calls,
    approvalCalls,
    ctx,
    files,
    agent: { id: 'agent-1', session: { id: 'session-1' } },
    setRemoteState(next) {
      state = { ...next }
    },
    getRemoteState() {
      return state
    },
    async waitOp(opId, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const snapshot = service.getOperation(opId, t)
        if (snapshot.state !== 'running') return snapshot
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`operation ${opId} did not finish`)
    },
    registerTools() {
      const disposers = registerRemoteTools(toolsCtx, service, (definition) => definition)
      return { definitions: toolDefinitions, disposers }
    },
    registerCommands() {
      const disposers = registerRemoteCommands(commandsCtx, service)
      return { definitions: commandDefinitions, disposers, getDisposeCount: () => commandDisposeCount }
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

export async function callTool(definitions, name, args = {}, exec = {}) {
  const definition = definitions.find((item) => item.name === name)
  if (definition === undefined) throw new Error(`tool not registered: ${name}`)
  const controller = new AbortController()
  const execution = {
    name,
    callId: 'call-1',
    agent: undefined,
    signal: controller.signal,
    ...exec,
  }
  try {
    const text = await definition.execute(args, execution)
    return JSON.parse(text)
  } catch (error) {
    return { thrown: error }
  }
}

export async function callCommand(definitions, rawInput) {
  const definition = definitions.find((item) => item.name === 'remote-workspace')
  if (definition === undefined) throw new Error('remote-workspace command not registered')
  return definition.handler({ rawInput, agent: { id: 'agent-1' }, attachments: [], signal: new AbortController().signal })
}
