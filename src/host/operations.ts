import type { OpStep, OperationSnapshot } from '../shared/types.js'
import type { Translator } from './i18n.js'

export interface OperationHandle {
  readonly opId: string
  readonly snapshot: OperationSnapshot
  /** Aborted when the operation is cancelled (e.g. interrupting an in-flight connect). */
  readonly signal: AbortSignal
  addStep(label: string): string
  step(id: string, state: OpStep['state'], detail?: string): void
  log(line: string): void
  /** Record structured result data; preserved even when the operation later fails. */
  setResult(result: Record<string, unknown>): void
  finish(result?: Record<string, unknown>): void
  fail(error: unknown): void
}

const MAX_LOGS = 250
const MAX_OPERATIONS = 60

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

export class OperationManager {
  private readonly operations = new Map<string, OperationSnapshot>()
  private readonly controllers = new Map<string, AbortController>()
  private counter = 0

  start(
    kind: OperationSnapshot['kind'],
    title: string,
    machineId: string | undefined,
    runner: (handle: OperationHandle) => Promise<Record<string, unknown> | undefined>,
    t: Translator,
  ): string {
    this.counter += 1
    const opId = `op-${Date.now().toString(36)}-${this.counter}`
    const snapshot: OperationSnapshot = {
      opId,
      kind,
      ...(machineId === undefined ? {} : { machineId }),
      title,
      state: 'running',
      steps: [],
      logs: [],
      startedAt: Date.now(),
    }
    this.operations.set(opId, snapshot)
    this.prune()
    const controller = new AbortController()
    this.controllers.set(opId, controller)
    const handle: OperationHandle = {
      opId,
      snapshot,
      signal: controller.signal,
      addStep(label: string): string {
        const id = `s${snapshot.steps.length + 1}`
        snapshot.steps.push({ id, label, state: 'pending' })
        return id
      },
      step(id: string, state: OpStep['state'], detail?: string): void {
        const target = snapshot.steps.find((item) => item.id === id)
        if (target === undefined) return
        target.state = state
        if (detail !== undefined) target.detail = detail
      },
      log(line: string): void {
        const stamp = new Date().toLocaleTimeString(t.tag, { hour12: false })
        snapshot.logs.push(`[${stamp}] ${line}`)
        if (snapshot.logs.length > MAX_LOGS) snapshot.logs.splice(0, snapshot.logs.length - MAX_LOGS)
      },
      setResult(result: Record<string, unknown>): void {
        snapshot.result = result
      },
      finish(result?: Record<string, unknown>): void {
        snapshot.state = 'done'
        snapshot.finishedAt = Date.now()
        if (result !== undefined) snapshot.result = result
      },
      fail(error: unknown): void {
        snapshot.state = 'error'
        snapshot.finishedAt = Date.now()
        snapshot.error = error instanceof Error ? error.message : String(error)
        const code = errorCodeOf(error)
        if (code !== undefined) snapshot.errorCode = code
      },
    }
    void (async () => {
      try {
        const result = await runner(handle)
        if (snapshot.state === 'running') handle.finish(result)
      } catch (error) {
        if (snapshot.state === 'running') handle.fail(error)
      } finally {
        this.controllers.delete(opId)
      }
    })()
    return opId
  }

  get(opId: string): OperationSnapshot | undefined {
    return this.operations.get(opId)
  }

  /** Mark a running operation as aborted and trigger its signal so the runner can unwind. */
  abort(opId: string, message: string): boolean {
    const snapshot = this.operations.get(opId)
    if (snapshot === undefined || snapshot.state !== 'running') return false
    snapshot.state = 'error'
    snapshot.finishedAt = Date.now()
    snapshot.error = message
    snapshot.errorCode = 'ABORTED'
    this.controllers.get(opId)?.abort()
    return true
  }

  /** Find the id of a still-running operation of the given kind for a machine. */
  findRunning(kind: OperationSnapshot['kind'], machineId: string): string | undefined {
    for (const op of this.operations.values()) {
      if (op.state === 'running' && op.kind === kind && op.machineId === machineId) return op.opId
    }
    return undefined
  }

  private prune(): void {
    if (this.operations.size <= MAX_OPERATIONS) return
    const sorted = [...this.operations.values()].sort((a, b) => a.startedAt - b.startedAt)
    for (const op of sorted.slice(0, this.operations.size - MAX_OPERATIONS)) {
      if (op.state !== 'running') this.operations.delete(op.opId)
    }
  }
}
