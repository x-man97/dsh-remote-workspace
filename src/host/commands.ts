import type { OperationSnapshot, PlanResult, PluginRow, Settings } from '../shared/types.js'
import { ServiceError } from './errors.js'
import { createTranslator, type HostLocale, type Translator } from './i18n.js'
import type { PluginPlanInput, RemoteWorkspaceService } from './service.js'
import { errorMessage } from './util.js'

const MAX_OUTPUT_CHARS = 4000
const MAX_LIST_LINES = 20
const MAX_WORKSPACE_LINES = 10
const MAX_LOG_LINES = 10
const MAX_OPS_LINES = 10

const BOOLEAN_OPTIONS = new Set(['--config', '--no-config', '--data', '--no-data', '--overwrite', '--confirm-external'])
const VALUE_OPTIONS = new Set(['--approve-builds'])

function resolveHostLocale(): HostLocale {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale ?? ''
    return locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'zh'
  }
}

function tokenize(input: string, t: Translator): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let has = false
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined
        continue
      }
      if (ch === '\\' && quote === '"' && index + 1 < input.length) {
        current += input[index + 1]
        index += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (has || current !== '') {
        tokens.push(current)
        current = ''
        has = false
      }
      continue
    }
    current += ch
  }
  if (quote !== undefined) throw new ServiceError('INVALID_ARGUMENT', t('cmd.unclosedQuote'))
  if (has || current !== '') tokens.push(current)
  return tokens
}

interface ParsedLine {
  positionals: string[]
  options: Map<string, string | true>
}

function parseLine(rawInput: string, t: Translator): ParsedLine {
  const tokens = tokenize(rawInput, t)
  const positionals: string[] = []
  const options = new Map<string, string | true>()
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    if (BOOLEAN_OPTIONS.has(token)) {
      options.set(token, true)
      continue
    }
    if (VALUE_OPTIONS.has(token)) {
      const value = tokens[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new ServiceError('INVALID_ARGUMENT', t('cmd.missingValue', { option: token }))
      }
      options.set(token, value)
      index += 1
      continue
    }
    throw new ServiceError('INVALID_ARGUMENT', t('cmd.unknownOption', { option: token }))
  }
  return { positionals, options }
}

function assertOptions(parsed: ParsedLine, allowed: string[], t: Translator): void {
  for (const option of parsed.options.keys()) {
    if (!allowed.includes(option)) {
      throw new ServiceError('INVALID_ARGUMENT', t('cmd.unknownOption', { option }))
    }
  }
}

function capOutput(text: string, t: Translator): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_OUTPUT_CHARS - 40)}\n${t('cmd.truncated')}`
}

function stateLabel(state: string, t: Translator): string {
  switch (state) {
    case 'disconnected':
      return t('cmd.state.disconnected')
    case 'checking':
      return t('cmd.state.checking')
    case 'provisioning':
      return t('cmd.state.provisioning')
    case 'starting':
      return t('cmd.state.starting')
    case 'tunnelling':
      return t('cmd.state.tunnelling')
    case 'connected':
      return t('cmd.state.connected')
    case 'failed':
      return t('cmd.state.failed')
    default:
      return state
  }
}

function opStateLabel(state: string, t: Translator): string {
  if (state === 'running') return t('cmd.opState.running')
  if (state === 'done') return t('cmd.opState.done')
  if (state === 'error') return t('cmd.opState.error')
  return state
}

function pluginStatusLabel(status: PluginRow['status'], t: Translator): string {
  switch (status) {
    case 'not-installed':
      return t('cmd.pluginStatus.not-installed')
    case 'installed':
      return t('cmd.pluginStatus.installed')
    case 'version-mismatch':
      return t('cmd.pluginStatus.version-mismatch')
    case 'disabled':
      return t('cmd.pluginStatus.disabled')
    case 'remote-only':
      return t('cmd.pluginStatus.remote-only')
    case 'core':
      return t('cmd.pluginStatus.core')
    case 'self':
      return t('cmd.pluginStatus.self')
    case 'error':
      return t('cmd.pluginStatus.error')
    default:
      return status
  }
}

function statusExtra(status: { localPort?: number; runtimeVersion?: string; message?: string }, t: Translator): string {
  const parts: string[] = []
  if (status.localPort !== undefined) parts.push(`127.0.0.1:${status.localPort}`)
  if (status.runtimeVersion !== undefined) parts.push(`DSH ${status.runtimeVersion}`)
  const extra = parts.length === 0 ? '' : ` · ${parts.join(' · ')}`
  return status.message === undefined ? extra : `${extra} · ${status.message.slice(0, 120)}`
}

function formatOperationDetail(snapshot: OperationSnapshot, t: Translator, includeLogs: boolean): string[] {
  const lines = [
    t('cmd.opDetail', {
      opId: snapshot.opId,
      kind: snapshot.kind,
      state: opStateLabel(snapshot.state, t),
    }),
  ]
  if (snapshot.error !== undefined) lines.push(t('cmd.errorLine', { message: snapshot.error }))
  if (snapshot.errorCode === 'BUILD_APPROVAL_REQUIRED' && typeof snapshot.result?.planId === 'string') {
    const planId = snapshot.result.planId
    const rawPending = snapshot.result.pendingBuilds
    const pending = Array.isArray(rawPending) ? rawPending.filter((item): item is string => typeof item === 'string') : []
    const names = pending.join(',')
    lines.push(t('cmd.applyBlocked', { planId, opId: snapshot.opId, names }))
    lines.push(t('cmd.applyApprovalHint', { planId, names }))
  }
  if (snapshot.steps.length > 0) {
    lines.push(t('cmd.opSteps'))
    for (const step of snapshot.steps) {
      lines.push(
        t('cmd.stepLine', {
          state: step.state,
          label: step.label,
          detail: step.detail === undefined ? '' : ` — ${step.detail}`,
        }),
      )
    }
  }
  if (includeLogs && snapshot.logs.length > 0) {
    lines.push(t('cmd.opLogs'))
    lines.push(...snapshot.logs.slice(-MAX_LOG_LINES))
  }
  return lines
}

function formatPlan(plan: PlanResult, t: Translator): string {
  const minutes = Math.max(1, Math.round((plan.expiresAt - Date.now()) / 60000))
  const lines = [
    t('cmd.planCreated', {
      planId: plan.planId,
      minutes,
      policy: plan.conflictPolicy === 'overwriteRemote' ? t('cmd.policy.overwriteRemote') : t('cmd.policy.keepRemote'),
    }),
  ]
  for (const item of plan.items) {
    const versions =
      item.localVersion === undefined && item.remoteVersion === undefined
        ? ''
        : t('cmd.planVersions', { local: item.localVersion ?? '—', remote: item.remoteVersion ?? '—' })
    lines.push(
      t('cmd.planItem', {
        name: item.name,
        action: item.action === 'none' ? t('cmd.action.none') : t(`action.${item.action}`),
        versions,
        notes: item.notes.length === 0 ? '—' : item.notes.join(t('sep.semicolon')),
      }),
    )
  }
  for (const warning of plan.warnings) lines.push(t('cmd.planWarning', { warning }))
  lines.push(
    plan.external === true
      ? t('cmd.planApplyHintExternal', { planId: plan.planId })
      : t('cmd.planApplyHint', { planId: plan.planId }),
  )
  return lines.join('\n')
}

function resolveFlags(parsed: ParsedLine, t: Translator): { syncConfig?: boolean; syncData?: boolean; overwrite: boolean } {
  if (parsed.options.has('--config') && parsed.options.has('--no-config')) {
    throw new ServiceError('INVALID_ARGUMENT', t('cmd.conflictOption', { a: '--config', b: '--no-config' }))
  }
  if (parsed.options.has('--data') && parsed.options.has('--no-data')) {
    throw new ServiceError('INVALID_ARGUMENT', t('cmd.conflictOption', { a: '--data', b: '--no-data' }))
  }
  const syncConfig = parsed.options.has('--config') ? true : parsed.options.has('--no-config') ? false : undefined
  const syncData = parsed.options.has('--data') ? true : parsed.options.has('--no-data') ? false : undefined
  return {
    ...(syncConfig === undefined ? {} : { syncConfig }),
    ...(syncData === undefined ? {} : { syncData }),
    overwrite: parsed.options.has('--overwrite'),
  }
}

async function dispatch(service: RemoteWorkspaceService, invocation: any, t: Translator): Promise<string> {
  const parsed = parseLine(String(invocation?.rawInput ?? ''), t)
  const subcommand = (parsed.positionals[0] ?? 'list').toLowerCase()
  const args = parsed.positionals.slice(1)

  const machineArg = (): ReturnType<RemoteWorkspaceService['resolveMachineRef']> => {
    const ref = args[0]
    if (ref === undefined || ref.trim() === '') {
      throw new ServiceError('INVALID_ARGUMENT', t('cmd.missingMachine'))
    }
    return service.resolveMachineRef(ref, t)
  }

  if (subcommand === 'help' || subcommand === '--help') {
    return t('cmd.help')
  }

  if (subcommand === 'list') {
    assertOptions(parsed, [], t)
    const machines = service.listMachines()
    if (machines.length === 0) return t('cmd.noMachines')
    const lines = [t('cmd.machinesHeader', { count: machines.length })]
    for (const machine of machines) {
      const status = service.getMachineStatus(machine.id)
      lines.push(
        t('cmd.machineLine', {
          id: machine.id,
          name: machine.name,
          state: stateLabel(status.state, t),
          extra: statusExtra(status, t),
        }),
      )
      if (status.state === 'connected') {
        try {
          const workspaces = await service.getRemoteWorkspaces(machine.id, t)
          if (workspaces.length === 0) {
            lines.push(t('cmd.noWorkspaces'))
          } else {
            lines.push(t('cmd.workspacesHeader', { machine: machine.name }))
            for (const workspace of workspaces.slice(0, MAX_WORKSPACE_LINES)) {
              lines.push(
                t('cmd.workspaceLine', {
                  title: workspace.title,
                  path: workspace.path,
                  count: workspace.sessionCount,
                }),
              )
            }
            if (workspaces.length > MAX_WORKSPACE_LINES) {
              lines.push(t('cmd.pluginsMore', { count: workspaces.length - MAX_WORKSPACE_LINES }))
            }
          }
        } catch {
          // Workspace listing is best effort in the command overview.
        }
      }
    }
    return lines.join('\n')
  }

  if (subcommand === 'status') {
    assertOptions(parsed, [], t)
    const machine = machineArg()
    const status = service.getMachineStatus(machine.id)
    const lines = [
      t('cmd.statusLine', {
        id: machine.id,
        name: machine.name,
        state: stateLabel(status.state, t),
        extra: statusExtra(status, t),
      }),
    ]
    if (status.message !== undefined) lines.push(status.message)
    const latest = service.listOperations().filter((op) => op.machineId === machine.id)[0]
    if (latest !== undefined) lines.push(...formatOperationDetail(latest, t, true))
    return lines.join('\n')
  }

  if (subcommand === 'open') {
    assertOptions(parsed, [], t)
    const machine = machineArg()
    const workspaceRef = args[1]?.trim()
    const result = await service.openWhenConnected(
      machine.id,
      {
        ...(workspaceRef === undefined || workspaceRef === '' ? {} : { workspace: workspaceRef }),
        waitMs: 0,
      },
      t,
    )
    if (result.state === 'failed') {
      throw new ServiceError(result.errorCode ?? 'CONNECT_FAILED', result.error ?? t('common.unknown'))
    }
    if (result.state === 'connecting') {
      return t('cmd.openPending', { name: machine.name, opId: result.opId ?? '' })
    }
    const lines = [t('cmd.openConnected', { name: machine.name, port: result.localPort ?? 0 })]
    if (result.workspace !== undefined) {
      lines.push(`- ${result.workspace.title} · ${result.workspace.path}`)
    }
    if (!result.delivered) lines.push(t('cmd.openBrowserHint'))
    return lines.join('\n')
  }

  if (subcommand === 'connect') {
    assertOptions(parsed, [], t)
    const machine = machineArg()
    const opId = service.connect(machine.id, t)
    return t('cmd.connectingStarted', { name: machine.name, opId })
  }

  if (subcommand === 'disconnect') {
    assertOptions(parsed, [], t)
    const machine = machineArg()
    service.disconnect(machine.id)
    return t('cmd.disconnected', { name: machine.name })
  }

  if (subcommand === 'stop') {
    assertOptions(parsed, [], t)
    const machine = machineArg()
    const opId = service.stopRuntime(machine.id, t)
    return t('cmd.stopStarted', { name: machine.name, opId })
  }

  if (subcommand === 'plugins') {
    assertOptions(parsed, [], t)
    const machine = machineArg()
    const filter = (args[1] ?? '').trim().toLowerCase()
    const view = await service.getRemotePluginsView(machine.id, t)
    const counts: Record<string, number> = {}
    for (const row of view.rows) counts[row.status] = (counts[row.status] ?? 0) + 1
    const summary = t('cmd.pluginsSummary', {
      name: machine.name,
      notInstalled: counts['not-installed'] ?? 0,
      mismatch: counts['version-mismatch'] ?? 0,
      disabled: counts['disabled'] ?? 0,
      error: counts['error'] ?? 0,
      remoteOnly: counts['remote-only'] ?? 0,
      installed: counts['installed'] ?? 0,
    })
    const rows = view.rows.filter((row) => {
      if (row.status === 'installed' || row.status === 'self') return false
      if (filter === '') return true
      return row.name.toLowerCase().includes(filter) || row.title.toLowerCase().includes(filter)
    })
    if (rows.length === 0) return `${summary}\n${t('cmd.pluginsNone', { name: machine.name })}`
    const lines = [summary]
    for (const row of rows.slice(0, MAX_LIST_LINES)) {
      lines.push(
        t('cmd.pluginsRow', {
          name: row.name,
          status: pluginStatusLabel(row.status, t),
          versions: t('cmd.versions', {
            local: row.local?.version ?? '—',
            remote: row.remote?.version ?? '—',
          }),
        }),
      )
    }
    if (rows.length > MAX_LIST_LINES) lines.push(t('cmd.pluginsMore', { count: rows.length - MAX_LIST_LINES }))
    return lines.join('\n')
  }

  if (subcommand === 'install' || subcommand === 'sync' || subcommand === 'uninstall') {
    assertOptions(
      parsed,
      subcommand === 'uninstall'
        ? []
        : ['--config', '--no-config', '--data', '--no-data', '--overwrite'],
      t,
    )
    const machine = machineArg()
    const names: string[] = []
    for (const raw of args.slice(1)) {
      const name = raw.trim()
      if (name !== '' && !names.includes(name)) names.push(name)
    }
    if (names.length === 0) throw new ServiceError('INVALID_ARGUMENT', t('cmd.missingPlugins'))
    const flags = resolveFlags(parsed, t)
    const settings: Settings = service.getSettings()
    let conflictPolicy: Settings['defaultConflictPolicy'] | undefined
    let inputs: PluginPlanInput[]
    if (subcommand === 'install') {
      conflictPolicy = flags.overwrite ? 'overwriteRemote' : settings.defaultConflictPolicy
      inputs = names.map((name) => ({
        name,
        ...(flags.syncConfig === undefined ? {} : { syncConfig: flags.syncConfig }),
        ...(flags.syncData === undefined ? {} : { syncData: flags.syncData }),
      }))
    } else if (subcommand === 'sync') {
      conflictPolicy = flags.overwrite ? 'overwriteRemote' : 'keepRemote'
      inputs = names.map((name) => ({
        name,
        action: 'sync' as const,
        ...(flags.syncConfig === undefined ? {} : { syncConfig: flags.syncConfig }),
        ...(flags.syncData === undefined ? {} : { syncData: flags.syncData }),
      }))
    } else {
      inputs = names.map((name) => ({ name, action: 'uninstall' as const }))
    }
    const plan = await service.createPluginPlan(
      machine.id,
      inputs,
      conflictPolicy === undefined ? undefined : { conflictPolicy },
      t,
    )
    return formatPlan(plan, t)
  }

  if (subcommand === 'apply') {
    assertOptions(parsed, ['--approve-builds', '--confirm-external'], t)
    const planId = args[0]?.trim()
    if (planId === undefined || planId === '') {
      throw new ServiceError('INVALID_ARGUMENT', t('cmd.missingPlanId'))
    }
    const rawApproved = parsed.options.get('--approve-builds')
    const approvedBuilds =
      typeof rawApproved === 'string'
        ? rawApproved
            .split(',')
            .map((name) => name.trim())
            .filter((name) => name !== '')
        : undefined
    const opId = await service.applyPlan(
      planId,
      {
        ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
        ...(parsed.options.has('--confirm-external') ? { confirmExternal: true } : {}),
      },
      t,
    )
    const snapshot = await service.waitForOperation(opId, { timeoutMs: 0 }, t)
    if (snapshot.state === 'error') {
      if (snapshot.errorCode === 'BUILD_APPROVAL_REQUIRED') {
        const rawPending = snapshot.result?.pendingBuilds
        const pending = Array.isArray(rawPending)
          ? rawPending.filter((item): item is string => typeof item === 'string')
          : []
        const names = pending.join(',')
        return [
          t('cmd.applyBlocked', { planId, opId, names }),
          t('cmd.applyApprovalHint', { planId, names }),
        ].join('\n')
      }
      throw new ServiceError(
        snapshot.errorCode ?? 'APPLY_FAILED',
        t('cmd.applyFailed', { planId, opId, message: snapshot.error ?? snapshot.errorCode ?? '' }),
      )
    }
    return t('cmd.applyStarted', { planId, opId })
  }

  if (subcommand === 'ops') {
    assertOptions(parsed, [], t)
    const opId = args[0]?.trim()
    if (opId !== undefined && opId !== '') {
      const snapshot = service.getOperation(opId, t)
      return formatOperationDetail(snapshot, t, true).join('\n')
    }
    const operations = service.listOperations()
    if (operations.length === 0) return t('cmd.opsNone')
    const lines = [t('cmd.opsHeader')]
    for (const snapshot of operations.slice(0, MAX_OPS_LINES)) {
      const detail = snapshot.errorCode ?? snapshot.error
      lines.push(
        t('cmd.opLine', {
          opId: snapshot.opId,
          kind: snapshot.kind,
          machine: snapshot.machineId ?? '—',
          state: opStateLabel(snapshot.state, t),
          detail: detail === undefined ? '' : ` · ${detail}`,
        }),
      )
    }
    return lines.join('\n')
  }

  if (subcommand === 'cancel') {
    assertOptions(parsed, [], t)
    const opId = args[0]?.trim()
    if (opId === undefined || opId === '') {
      throw new ServiceError('INVALID_ARGUMENT', t('cmd.missingOpId'))
    }
    const result = service.cancelOperation(opId, t)
    return result.cancelled ? t('cmd.cancelled', { opId }) : t('cmd.cancelFailed', { opId })
  }

  throw new ServiceError('INVALID_ARGUMENT', t('cmd.unknown', { subcommand }))
}

async function executeCommand(
  service: RemoteWorkspaceService,
  invocation: any,
): Promise<{ kind: 'success' | 'error'; text: string }> {
  const t = createTranslator(resolveHostLocale())
  try {
    const text = await dispatch(service, invocation, t)
    return { kind: 'success', text: capOutput(text, t) }
  } catch (error) {
    const text = error instanceof Error ? error.message : errorMessage(error)
    return { kind: 'error', text: capOutput(text, t) }
  }
}

export function registerRemoteCommands(ctx: any, service: RemoteWorkspaceService): Array<() => void> {
  const dispose = ctx.commands.register({
    definitionId: '@x-man007/dsh-remote-workspace',
    name: 'remote-workspace',
    description: 'Manage remote workspaces, runtimes and remote plugins',
    input: {
      hint: '[list|status|open|connect|disconnect|stop|plugins|install|sync|uninstall|apply|ops|cancel|help] ...',
    },
    handler: (invocation: any) => executeCommand(service, invocation),
  })
  return typeof dispose === 'function' ? [dispose as () => void] : []
}
