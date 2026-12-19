import type { ConflictPolicy, OperationSnapshot, PlanResult, PluginRowStatus } from '../shared/types.js'
import { requireWriteApproval } from './approval.js'
import { ServiceError } from './errors.js'
import { createTranslator, type HostLocale, type Translator } from './i18n.js'
import type { PluginPlanInput, RemoteWorkspaceService } from './service.js'

export type DefineTool = (options: Record<string, unknown>) => unknown

const MAX_LOG_LINES = 50
const MAX_LOG_CHARS = 8192
const MAX_PLAN_CONFIG_ENTRY_CHARS = 2048
const MAX_PLAN_CONFIG_TOTAL_CHARS = 32768
const MAX_PLAN_DATA_FILES = 200
const DEFAULT_WAIT_MS = 15000
const MAX_WAIT_MS = 120000
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200
const DEFAULT_OPS_LIMIT = 10
const MAX_OPS_LIMIT = 30

const WRITE_TOOL_TITLES: Record<string, string> = {
  remote_workspace_open: 'Open remote workspace',
  remote_workspace_connect: 'Connect remote machine',
  remote_workspace_disconnect: 'Disconnect remote machine',
  remote_workspace_stop_runtime: 'Stop remote runtime',
}

function resolveHostLocale(): HostLocale {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale ?? ''
    return locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'zh'
  }
}

function ok(value: unknown): string {
  return JSON.stringify({ ok: true, value })
}

function fail(error: ServiceError): string {
  return JSON.stringify({
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    },
  })
}

/** Run one tool body: business failures become a structured envelope; caller aborts keep propagating. */
function runTool(exec: any, fn: (t: Translator) => Promise<unknown> | unknown): Promise<string> {
  const t = createTranslator(resolveHostLocale())
  return (async () => {
    try {
      if (exec?.signal?.aborted === true) throw exec.signal.reason ?? new Error('tool call aborted')
      return ok(await fn(t))
    } catch (error) {
      if (exec?.signal?.aborted === true) throw exec.signal.reason ?? new Error('tool call aborted')
      if (error instanceof ServiceError) return fail(error)
      throw error
    }
  })()
}

function waitBudget(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_WAIT_MS
  return Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(raw)))
}

function trimLogs(snapshot: OperationSnapshot): { logs: string[]; logsTruncated: boolean } {
  const logs = snapshot.logs ?? []
  let tail = logs.slice(-MAX_LOG_LINES)
  let text = tail.join('\n')
  while (tail.length > 1 && text.length > MAX_LOG_CHARS) {
    tail = tail.slice(1)
    text = tail.join('\n')
  }
  const truncated = tail.length < logs.length || text.length > MAX_LOG_CHARS
  if (text.length > MAX_LOG_CHARS) text = text.slice(-MAX_LOG_CHARS)
  return { logs: text === '' ? [] : text.split('\n'), logsTruncated: truncated }
}

function trimSnapshot(snapshot: OperationSnapshot, options: { logs?: boolean } = {}): Record<string, unknown> {
  return {
    opId: snapshot.opId,
    kind: snapshot.kind,
    ...(snapshot.machineId === undefined ? {} : { machineId: snapshot.machineId }),
    title: snapshot.title,
    state: snapshot.state,
    steps: snapshot.steps,
    ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
    ...(snapshot.errorCode === undefined ? {} : { errorCode: snapshot.errorCode }),
    startedAt: snapshot.startedAt,
    ...(snapshot.finishedAt === undefined ? {} : { finishedAt: snapshot.finishedAt }),
    ...(snapshot.result === undefined ? {} : { result: snapshot.result }),
    ...(options.logs === false ? {} : trimLogs(snapshot)),
  }
}

function planResultDto(result: PlanResult): Record<string, unknown> {
  let configBudget = MAX_PLAN_CONFIG_TOTAL_CHARS
  let configTruncated = false
  let dataFilesTruncated = false
  const items = result.items.map((item) => {
    const configEntries = item.configEntries.map((entry) => {
      if (configBudget <= 0) {
        configTruncated = true
        return { key: entry.key, yaml: '' }
      }
      let yaml = entry.yaml
      if (yaml.length > MAX_PLAN_CONFIG_ENTRY_CHARS) {
        yaml = yaml.slice(0, MAX_PLAN_CONFIG_ENTRY_CHARS)
        configTruncated = true
      }
      if (yaml.length > configBudget) {
        yaml = yaml.slice(0, configBudget)
        configTruncated = true
      }
      configBudget -= yaml.length
      return { key: entry.key, yaml }
    })
    const dataFiles = item.dataFiles.slice(0, MAX_PLAN_DATA_FILES)
    if (item.dataFiles.length > MAX_PLAN_DATA_FILES) dataFilesTruncated = true
    return {
      name: item.name,
      action: item.action,
      ...(item.localVersion === undefined ? {} : { localVersion: item.localVersion }),
      ...(item.remoteVersion === undefined ? {} : { remoteVersion: item.remoteVersion }),
      canInstall: item.canInstall,
      notes: item.notes,
      configEntries,
      dataFiles,
      dataFileCount: item.dataFiles.length,
      dataTotalBytes: item.dataTotalBytes,
    }
  })
  return {
    planId: result.planId,
    expiresAt: result.expiresAt,
    machineId: result.machineId,
    conflictPolicy: result.conflictPolicy,
    items,
    warnings: result.warnings,
    ...(configTruncated || dataFilesTruncated ? { truncated: true } : {}),
  }
}

function stringArg(value: unknown, name: string, t: Translator): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: name }))
  }
  return value.trim()
}

function conflictPolicyArg(value: unknown, t: Translator): ConflictPolicy | undefined {
  if (value === undefined) return undefined
  if (value === 'keepRemote' || value === 'overwriteRemote') return value
  throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'conflictPolicy' }))
}

function pluginInputsArg(raw: unknown, t: Translator): PluginPlanInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins' }))
  }
  return raw.map((item) => {
    if (typeof item === 'string') {
      const name = item.trim()
      if (name === '') throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins' }))
      return { name }
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins' }))
    }
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name === '') throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins[].name' }))
    const input: PluginPlanInput = { name }
    if (record.action !== undefined) {
      if (
        record.action !== 'auto' &&
        record.action !== 'install' &&
        record.action !== 'update' &&
        record.action !== 'sync' &&
        record.action !== 'uninstall'
      ) {
        throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins[].action' }))
      }
      input.action = record.action
    }
    if (record.syncConfig !== undefined) {
      if (typeof record.syncConfig !== 'boolean') {
        throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins[].syncConfig' }))
      }
      input.syncConfig = record.syncConfig
    }
    if (record.syncData !== undefined) {
      if (typeof record.syncData !== 'boolean') {
        throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins[].syncData' }))
      }
      input.syncData = record.syncData
    }
    return input
  })
}

function pluginNamesArg(raw: unknown, t: Translator): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins' }))
  }
  const names: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'plugins' }))
    }
    const name = item.trim()
    if (!names.includes(name)) names.push(name)
  }
  return names
}

function approvedBuildsArg(raw: unknown, t: Translator): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'approvedBuilds' }))
  }
  return raw as string[]
}

function textOutput(): Record<string, unknown> {
  return {
    schema: { type: 'string' },
    render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
  }
}

function presentCallOf(kind: 'read' | 'other', title: string): (args: unknown) => Record<string, unknown> {
  return (args: unknown) => ({ card: 'generic', title, kind, rawInput: args })
}

export function registerRemoteTools(ctx: any, service: RemoteWorkspaceService, defineTool: DefineTool): Array<() => void> {
  const disposers: Array<() => void> = []
  const register = (definition: unknown): void => {
    const dispose = ctx.tools.register(definition)
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  }

  register(
    defineTool({
      name: 'remote_workspace_list',
      description:
        'List configured remote machines (SSH config, manual and WSL) with their connection/runtime state and the workspaces present on connected machines. Read-only; never starts a connection.',
      parameters: {},
      output: textOutput(),
      presentCall: presentCallOf('read', 'List remote machines'),
      execute: (_args: unknown, exec: any) =>
        runTool(exec, async (t) => {
          const machines = service.listMachines()
          const results: Record<string, unknown>[] = []
          for (const machine of machines) {
            const status = service.getMachineStatus(machine.id)
            const item: Record<string, unknown> = {
              id: machine.id,
              name: machine.name,
              source: machine.source,
              host: machine.host,
              port: machine.port,
              user: machine.user,
              ...(machine.distro === undefined ? {} : { distro: machine.distro }),
              ...(machine.hidden === true ? { hidden: true } : {}),
              state: status.state,
              ...(status.message === undefined ? {} : { stateMessage: status.message }),
              ...(status.localPort === undefined ? {} : { localPort: status.localPort }),
              ...(status.remotePort === undefined ? {} : { remotePort: status.remotePort }),
              ...(status.runtimeVersion === undefined ? {} : { runtimeVersion: status.runtimeVersion }),
              credentialMode: machine.credentialMode,
              installNetwork: machine.installNetwork,
            }
            if (status.state === 'connected') {
              try {
                item.workspaces = (await service.getRemoteWorkspaces(machine.id, t)).map((workspace) => ({
                  id: workspace.id,
                  title: workspace.title,
                  path: workspace.path,
                  sessionCount: workspace.sessionCount,
                }))
              } catch (error) {
                item.workspacesError = error instanceof Error ? error.message : String(error)
              }
            }
            results.push(item)
          }
          return { machines: results, total: results.length }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_workspace_status',
      description:
        'Return the status snapshot of one remote machine (resolved by id or name), its latest operation summary and optional log tail, and optionally its remote workspaces. Read-only.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name (for example wsl:Ubuntu or a host alias).' },
        includeLogs: { type: 'boolean', description: 'Include the log tail of the latest operation (default true).' },
        includeWorkspaces: { type: 'boolean', description: 'Include remote workspaces when connected (default false).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('read', 'Remote machine status'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          const status = service.getMachineStatus(machine.id)
          const ops = service.listOperations().filter((op) => op.machineId === machine.id)
          const latest = ops[0]
          let workspaces: Record<string, unknown>[] | undefined
          let workspacesError: string | undefined
          if (args.includeWorkspaces === true && status.state === 'connected') {
            try {
              workspaces = (await service.getRemoteWorkspaces(machine.id, t)).map((workspace) => ({
                id: workspace.id,
                title: workspace.title,
                path: workspace.path,
                sessionCount: workspace.sessionCount,
              }))
            } catch (error) {
              workspacesError = error instanceof Error ? error.message : String(error)
            }
          }
          return {
            machine: {
              id: machine.id,
              name: machine.name,
              source: machine.source,
              host: machine.host,
              port: machine.port,
              user: machine.user,
              ...(machine.distro === undefined ? {} : { distro: machine.distro }),
              ...(machine.hidden === true ? { hidden: true } : {}),
              credentialMode: machine.credentialMode,
              installNetwork: machine.installNetwork,
            },
            status,
            operationsCount: ops.length,
            ...(latest === undefined ? {} : { latestOperation: trimSnapshot(latest, { logs: args.includeLogs !== false }) }),
            ...(workspaces === undefined ? {} : { workspaces }),
            ...(workspacesError === undefined ? {} : { workspacesError }),
          }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_workspace_open',
      description:
        'Ensure the remote machine is connected and ask the local UI to open its remote window. When already connected this only has a local window side effect; when not connected it connects first, which requires user approval.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        workspace: { type: 'string', description: 'Optional remote workspace id, title or path to resolve and report.' },
        waitMs: { type: 'number', description: 'How long to wait for an in-flight connection, 0-120000 ms (default 15000).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', 'Open remote workspace'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          if (service.getMachineStatus(machine.id).state !== 'connected') {
            await requireWriteApproval(ctx, exec, {
              reason: t('approval.reason.open', { machine: machine.name }),
              t,
            })
          }
          return service.openWhenConnected(
            machine.id,
            {
              ...(typeof args.workspace === 'string' && args.workspace.trim() !== ''
                ? { workspace: args.workspace.trim() }
                : {}),
              waitMs: waitBudget(args.waitMs),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
            t,
          )
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_workspace_connect',
      description:
        'Connect a remote machine (provision/start the managed runtime and open the local tunnel). Requires user approval; waits up to waitMs for completion and then returns the operation snapshot.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        waitMs: { type: 'number', description: 'How long to wait for completion, 0-120000 ms (default 15000).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', WRITE_TOOL_TITLES.remote_workspace_connect!),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          await requireWriteApproval(ctx, exec, {
            reason: t('approval.reason.connect', { machine: machine.name }),
            t,
          })
          const opId = service.connect(machine.id, t)
          const snapshot = await service.waitForOperation(
            opId,
            {
              timeoutMs: waitBudget(args.waitMs),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
            t,
          )
          return trimSnapshot(snapshot)
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_workspace_disconnect',
      description:
        'Close the local tunnel to a machine while keeping its remote runtime. Requires user approval.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', WRITE_TOOL_TITLES.remote_workspace_disconnect!),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          await requireWriteApproval(ctx, exec, {
            reason: t('approval.reason.disconnect', { machine: machine.name }),
            t,
          })
          service.disconnect(machine.id)
          return { machineId: machine.id, state: 'disconnected' }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_workspace_stop_runtime',
      description:
        'Stop the managed remote runtime on a machine and disconnect it. Destructive: requires user approval.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        waitMs: { type: 'number', description: 'How long to wait for completion, 0-120000 ms (default 15000).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', WRITE_TOOL_TITLES.remote_workspace_stop_runtime!),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          await requireWriteApproval(ctx, exec, {
            reason: t('approval.reason.stop', { machine: machine.name }),
            t,
          })
          const opId = service.stopRuntime(machine.id, t)
          const snapshot = await service.waitForOperation(
            opId,
            {
              timeoutMs: waitBudget(args.waitMs),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
            t,
          )
          return trimSnapshot(snapshot)
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_plugins_list',
      description:
        'List locally installed plugins compared with the remote machine state (not installed, installed, version mismatch, disabled, error, remote only). The machine must be connected. Read-only.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        filter: { type: 'string', description: 'Case-insensitive substring filter on plugin name or title.' },
        status: {
          type: 'string',
          enum: ['all', 'not-installed', 'installed', 'version-mismatch', 'disabled', 'remote-only', 'core', 'self', 'error'],
          description: 'Only return rows with this status (default all).',
        },
        offset: { type: 'number', description: 'Zero-based row offset (default 0).' },
        limit: { type: 'number', description: 'Page size 1-200 (default 50).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('read', 'List remote plugins'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          const view = await service.getRemotePluginsView(machine.id, t)
          const filter = typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : ''
          const status = typeof args.status === 'string' ? (args.status as PluginRowStatus | 'all') : 'all'
          const counts: Record<string, number> = {}
          for (const row of view.rows) counts[row.status] = (counts[row.status] ?? 0) + 1
          const filtered = view.rows.filter((row) => {
            if (status !== 'all' && row.status !== status) return false
            if (filter === '') return true
            return row.name.toLowerCase().includes(filter) || row.title.toLowerCase().includes(filter)
          })
          const offsetRaw = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.floor(args.offset) : 0
          const offset = Math.max(0, offsetRaw)
          const limitRaw =
            typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_LIST_LIMIT
          const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, limitRaw))
          const page = filtered.slice(offset, offset + limit).map((row) => ({
            name: row.name,
            title: row.title,
            status: row.status,
            ...(row.local?.version === undefined ? {} : { localVersion: row.local.version }),
            ...(row.remote?.version === undefined ? {} : { remoteVersion: row.remote.version }),
            ...(row.local === undefined
              ? {}
              : {
                  local: {
                    source: row.local.source,
                    isSelf: row.local.isSelf,
                    hasLocalDir: row.local.hasLocalDir,
                    official: row.local.official,
                  },
                }),
            ...(row.remote === undefined
              ? {}
              : { remote: { version: row.remote.version, enabled: row.remote.enabled, installed: row.remote.installed } }),
            description: row.description,
          }))
          return {
            machineId: machine.id,
            machineName: machine.name,
            total: filtered.length,
            offset,
            limit,
            nextOffset: offset + page.length < filtered.length ? offset + page.length : null,
            counts,
            rows: page,
          }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_plugin_plan',
      description:
        'Generate and register a remote plugin plan (install/update/sync/uninstall) without changing the remote. Returns a planId, expiry, conflict policy and preview items (notes, config entries, data files, warnings). The machine must be connected.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        plugins: {
          type: 'array',
          required: true,
          items: { type: 'json' },
          description:
            'Plugin names, or objects { name, action?: install|update|sync|uninstall|auto, syncConfig?: boolean, syncData?: boolean }.',
        },
        conflictPolicy: {
          type: 'string',
          enum: ['keepRemote', 'overwriteRemote'],
          description: 'Conflict policy locked into the plan (defaults to the plugin setting).',
        },
      },
      output: textOutput(),
      presentCall: presentCallOf('read', 'Plan remote plugins'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          const inputs = pluginInputsArg(args.plugins, t)
          const conflictPolicy = conflictPolicyArg(args.conflictPolicy, t)
          const result = await service.createPluginPlan(
            machine.id,
            inputs,
            conflictPolicy === undefined ? undefined : { conflictPolicy },
            t,
          )
          return planResultDto(result)
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_plugin_apply',
      description:
        'Execute a stored plan by planId (TTL and remote fingerprint are revalidated). Requires user approval. If build scripts are blocked, returns errorCode BUILD_APPROVAL_REQUIRED with pendingBuilds; retry the same planId with approvedBuilds only after the user explicitly approves those names in the conversation.',
      parameters: {
        planId: { type: 'string', required: true, description: 'Plan id returned by remote_plugin_plan.' },
        approvedBuilds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Names from pendingBuilds that the user explicitly approved running install scripts for. Never pass names without the user\'s explicit approval.',
        },
        waitMs: { type: 'number', description: 'How long to wait for completion, 0-120000 ms (default 15000).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', 'Apply remote plugin plan'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const planId = stringArg(args.planId, 'planId', t)
          const approvedBuilds = approvedBuildsArg(args.approvedBuilds, t)
          const external = service.getPlanOwnership(planId, t) === 'attached'
          await requireWriteApproval(ctx, exec, {
            reason: external
              ? t('approval.reason.applyExternal', { planId })
              : t('approval.reason.apply', { planId }),
            t,
          })
          const opId = await service.applyPlan(
            planId,
            {
              ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
              ...(external ? { confirmExternal: true } : {}),
            },
            t,
          )
          const snapshot = await service.waitForOperation(
            opId,
            {
              timeoutMs: waitBudget(args.waitMs),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
            t,
          )
          return trimSnapshot(snapshot)
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_plugin_sync',
      description:
        'Sync config/data of already-installed remote plugins (internal plan + apply). Defaults: syncConfig true, syncData true, conflictPolicy keepRemote. Requires user approval. Returns opId, planId and the operation snapshot.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        plugins: { type: 'array', required: true, items: { type: 'string' }, description: 'Plugin names.' },
        syncConfig: { type: 'boolean', description: 'Sync config entries (default true).' },
        syncData: { type: 'boolean', description: 'Sync data files (default true).' },
        conflictPolicy: {
          type: 'string',
          enum: ['keepRemote', 'overwriteRemote'],
          description: 'Conflict policy (default keepRemote).',
        },
        waitMs: { type: 'number', description: 'How long to wait for completion, 0-120000 ms (default 15000).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', 'Sync remote plugin config/data'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          if (machine.ownership === 'attached') {
            throw new ServiceError('ATTACH_UNSUPPORTED_OPERATION', t('attach.error.unsupportedOperation'))
          }
          const names = pluginNamesArg(args.plugins, t)
          const conflictPolicy = conflictPolicyArg(args.conflictPolicy, t) ?? 'keepRemote'
          if (args.syncConfig !== undefined && typeof args.syncConfig !== 'boolean') {
            throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'syncConfig' }))
          }
          if (args.syncData !== undefined && typeof args.syncData !== 'boolean') {
            throw new ServiceError('INVALID_ARGUMENT', t('error.invalidArgument', { detail: 'syncData' }))
          }
          const syncConfig = args.syncConfig === undefined ? true : (args.syncConfig as boolean)
          const syncData = args.syncData === undefined ? true : (args.syncData as boolean)
          const inputs: PluginPlanInput[] = names.map((name) => ({ name, action: 'sync', syncConfig, syncData }))
          await requireWriteApproval(ctx, exec, {
            reason: t('approval.reason.sync', { machine: machine.name }),
            t,
          })
          const plan = await service.createPluginPlan(machine.id, inputs, { conflictPolicy }, t)
          const opId = await service.applyPlan(plan.planId, {}, t)
          const snapshot = await service.waitForOperation(
            opId,
            {
              timeoutMs: waitBudget(args.waitMs),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
            t,
          )
          return { planId: plan.planId, ...trimSnapshot(snapshot) }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_plugin_uninstall',
      description:
        'Uninstall plugins from the remote machine (internal plan + apply). Remote config and data are kept. Destructive: requires user approval. Returns opId, planId and the operation snapshot.',
      parameters: {
        machine: { type: 'string', required: true, description: 'Machine id or name.' },
        plugins: { type: 'array', required: true, items: { type: 'string' }, description: 'Plugin names.' },
        waitMs: { type: 'number', description: 'How long to wait for completion, 0-120000 ms (default 15000).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', 'Uninstall remote plugins'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const machine = service.resolveMachineRef(stringArg(args.machine, 'machine', t), t)
          const external = machine.ownership === 'attached'
          const names = pluginNamesArg(args.plugins, t)
          await requireWriteApproval(ctx, exec, {
            reason: external
              ? t('approval.reason.uninstallExternal', { machine: machine.name, plugins: names.join(', ') })
              : t('approval.reason.uninstall', { machine: machine.name, plugins: names.join(', ') }),
            t,
          })
          const inputs: PluginPlanInput[] = names.map((name) => ({ name, action: 'uninstall' }))
          const plan = await service.createPluginPlan(machine.id, inputs, undefined, t)
          const opId = await service.applyPlan(plan.planId, external ? { confirmExternal: true } : {}, t)
          const snapshot = await service.waitForOperation(
            opId,
            {
              timeoutMs: waitBudget(args.waitMs),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
            t,
          )
          return { planId: plan.planId, ...trimSnapshot(snapshot) }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_operation_status',
      description:
        'Return one operation snapshot by opId (trimmed logs included), or the most recent operations (optionally filtered by machine). Read-only.',
      parameters: {
        opId: { type: 'string', description: 'Exact operation id.' },
        machine: { type: 'string', description: 'Filter recent operations by machine id or name.' },
        limit: { type: 'number', description: 'Page size for the recent list, 1-30 (default 10).' },
      },
      output: textOutput(),
      presentCall: presentCallOf('read', 'Remote operation status'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          if (typeof args.opId === 'string' && args.opId.trim() !== '') {
            const snapshot = service.getOperation(args.opId.trim(), t)
            return { operation: trimSnapshot(snapshot) }
          }
          let operations = service.listOperations()
          if (typeof args.machine === 'string' && args.machine.trim() !== '') {
            const machine = service.resolveMachineRef(args.machine, t)
            operations = operations.filter((op) => op.machineId === machine.id)
          }
          const limitRaw =
            typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_OPS_LIMIT
          const limit = Math.max(1, Math.min(MAX_OPS_LIMIT, limitRaw))
          return {
            total: operations.length,
            operations: operations.slice(0, limit).map((op) => trimSnapshot(op, { logs: false })),
          }
        }),
    }),
  )

  register(
    defineTool({
      name: 'remote_operation_cancel',
      description:
        'Cancel a running operation by opId. Connect operations abort and tear down; apply/stop operations stop at the next checkpoint. Requires user approval.',
      parameters: {
        opId: { type: 'string', required: true, description: 'Operation id.' },
      },
      output: textOutput(),
      presentCall: presentCallOf('other', 'Cancel remote operation'),
      execute: (args: any, exec: any) =>
        runTool(exec, async (t) => {
          const opId = stringArg(args.opId, 'opId', t)
          await requireWriteApproval(ctx, exec, { reason: t('approval.reason.cancel', { opId }), t })
          const result = service.cancelOperation(opId, t)
          return {
            cancelled: result.cancelled,
            ...(result.snapshot === undefined ? {} : { snapshot: trimSnapshot(result.snapshot) }),
          }
        }),
    }),
  )

  return disposers
}
