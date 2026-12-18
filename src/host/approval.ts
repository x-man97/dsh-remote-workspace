import { ServiceError } from './errors.js'
import type { Translator } from './i18n.js'

export interface ApprovalExec {
  name?: string
  callId?: unknown
  agent?: unknown
  signal?: AbortSignal
}

export interface WriteApprovalOptions {
  reason: string
  t: Translator
  toolName?: string
}

/**
 * One-shot write approval mirroring the built-in `plugin_manager` tool:
 * `danger-full-access` sessions run directly; every other mode asks the DSH approval
 * service and proceeds only on `allowed-once`. Missing channels, agents or policies
 * fail closed without running the action.
 */
export async function requireWriteApproval(ctx: any, exec: ApprovalExec, options: WriteApprovalOptions): Promise<void> {
  const toolName = options.toolName ?? exec.name ?? 'remote_workspace'
  let mode: string | undefined
  try {
    const sandboxPolicy = typeof ctx?.get === 'function' ? ctx.get('sandboxPolicy') : ctx?.sandboxPolicy
    if (sandboxPolicy !== undefined && typeof sandboxPolicy.resolve === 'function') {
      const session = (exec.agent as { session?: unknown } | undefined)?.session
      const policy = sandboxPolicy.resolve(session === undefined ? {} : { session })
      if (typeof policy?.mode === 'string') mode = policy.mode
    }
  } catch {
    mode = undefined
  }
  if (mode === 'danger-full-access') return

  const approver = typeof ctx?.get === 'function' ? ctx.get('approval') : ctx?.approval
  if (approver === undefined || typeof approver.request !== 'function' || exec.agent === undefined) {
    throw new ServiceError('APPROVAL_UNAVAILABLE', options.t('error.approvalUnavailable'))
  }
  let outcome: unknown
  try {
    outcome = await approver.request({
      agent: exec.agent,
      toolName,
      ...(exec.callId === undefined ? {} : { callId: exec.callId }),
      reason: options.reason,
      ...(exec.signal === undefined ? {} : { signal: exec.signal }),
    })
  } catch (error) {
    if (exec.signal?.aborted === true) throw exec.signal.reason ?? error
    throw new ServiceError('APPROVAL_UNAVAILABLE', options.t('error.approvalUnavailable'))
  }
  if (outcome === 'allowed-once') return
  if (outcome === 'rejected') throw new ServiceError('APPROVAL_DENIED', options.t('error.approvalDenied'))
  if (outcome === 'cancelled') {
    if (exec.signal?.aborted === true) throw exec.signal.reason ?? new Error('aborted')
    throw new ServiceError('APPROVAL_CANCELLED', options.t('error.approvalCancelled'))
  }
  throw new ServiceError('APPROVAL_UNAVAILABLE', options.t('error.approvalUnavailable'))
}
