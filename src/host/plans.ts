import { createHash } from 'node:crypto'

import type { PlanRequest, PlanResult, RemoteBundleInfo } from '../shared/types.js'

export const PLAN_TTL_MS = 10 * 60 * 1000
export const PLAN_MAX_RECORDS = 64

export interface PlanRecord {
  planId: string
  machineId: string
  createdAt: number
  expiresAt: number
  /** Plugin selections and conflict policy locked at plan time; apply cannot change them. */
  request: PlanRequest
  /** Remote bundle/config snapshot the plan was built against. */
  fingerprint: string
  result: PlanResult
}

/** Fingerprint of the remote state a Plan depends on: sorted bundle snapshot plus network/credential config. */
export function computePlanFingerprint(
  bundles: RemoteBundleInfo[],
  config: { credentialMode: string; installNetwork: string; npmRegistry: string; nodeMirror: string },
): string {
  const rows = bundles
    .map((bundle) => `${bundle.name}@${bundle.version ?? ''}:${bundle.enabled ? '1' : '0'}:${bundle.installed ? '1' : '0'}:${bundle.error ?? ''}`)
    .sort()
  const payload = [
    ...rows,
    `#config:${config.credentialMode}:${config.installNetwork}:${config.npmRegistry}:${config.nodeMirror}`,
  ].join('\n')
  return createHash('sha256').update(payload).digest('hex')
}

function cloneRequest(request: PlanRequest): PlanRequest {
  return {
    conflictPolicy: request.conflictPolicy,
    plugins: request.plugins.map((selection) => ({ ...selection })),
  }
}

/** Bounded in-memory store of generated plans (never persisted; contains no secrets). */
export class PlanStore {
  private readonly plans = new Map<string, PlanRecord>()
  private counter = 0

  create(
    machineId: string,
    request: PlanRequest,
    preview: Omit<PlanResult, 'planId' | 'expiresAt'>,
    fingerprint: string,
    nowMs = Date.now(),
  ): PlanRecord {
    this.prune(nowMs)
    this.counter += 1
    const planId = `plan-${nowMs.toString(36)}-${this.counter}`
    const expiresAt = nowMs + PLAN_TTL_MS
    const result: PlanResult = { ...preview, planId, expiresAt }
    const record: PlanRecord = {
      planId,
      machineId,
      createdAt: nowMs,
      expiresAt,
      request: cloneRequest(request),
      fingerprint,
      result,
    }
    this.plans.set(planId, record)
    if (this.plans.size > PLAN_MAX_RECORDS) {
      const oldest = [...this.plans.values()].sort((a, b) => a.createdAt - b.createdAt)
      for (const candidate of oldest.slice(0, this.plans.size - PLAN_MAX_RECORDS)) {
        this.plans.delete(candidate.planId)
      }
    }
    return record
  }

  get(planId: string): PlanRecord | undefined {
    return this.plans.get(planId)
  }

  delete(planId: string): void {
    this.plans.delete(planId)
  }

  prune(nowMs = Date.now()): void {
    for (const [planId, record] of this.plans) {
      if (record.expiresAt <= nowMs) this.plans.delete(planId)
    }
  }

  clear(): void {
    this.plans.clear()
  }
}
