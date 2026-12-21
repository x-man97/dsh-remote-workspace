import type {
  UiCloseRemoteEvent,
  UiCloseRemotePayload,
  UiEvent,
  UiEventsResponse,
  UiOpenRemoteEvent,
  UiOpenRemotePayload,
} from '../shared/types.js'

const MAX_EVENTS = 64
const DEFAULT_TTL_MS = 120_000
const DEFAULT_WAIT_MS = 25_000

/**
 * In-memory host → local UI event bus with a bounded replay buffer.
 * The client long-polls `subscribe()` over the authenticated `/api` channel;
 * events are never persisted or logged.
 */
export class UiEventBus {
  private seq = 0
  private readonly events: UiEvent[] = []
  private readonly waiters = new Set<() => void>()

  /** Append an open-remote event; `delivered` is true when at least one long-poll subscriber was waiting. */
  publish(payload: UiOpenRemotePayload, ttlMs = DEFAULT_TTL_MS): { event: UiOpenRemoteEvent; delivered: boolean } {
    return this.push<UiOpenRemoteEvent>({ type: 'open-remote', payload }, ttlMs)
  }

  /** Append a close-remote event so the local UI drops the machine's remote tab(s) on disconnect. */
  publishClose(
    machineId: UiCloseRemotePayload['machineId'],
    ttlMs = DEFAULT_TTL_MS,
  ): { event: UiCloseRemoteEvent; delivered: boolean } {
    return this.push<UiCloseRemoteEvent>({ type: 'close-remote', payload: { machineId } }, ttlMs)
  }

  private push<T extends UiEvent>(
    event: Omit<T, 'seq' | 'createdAt' | 'expiresAt'>,
    ttlMs: number,
  ): { event: T; delivered: boolean } {
    this.prune()
    this.seq += 1
    const createdAt = Date.now()
    const stored = {
      ...event,
      seq: this.seq,
      createdAt,
      expiresAt: createdAt + ttlMs,
    } as T
    this.events.push(stored)
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS)
    const delivered = this.waiters.size > 0
    for (const wake of [...this.waiters]) wake()
    return { event: stored, delivered }
  }

  /**
   * Return buffered events after `since`, or wait up to `waitMs` for new ones.
   * Aborting the signal or the timeout resolves with whatever is available.
   */
  subscribe(since: number, waitMs = DEFAULT_WAIT_MS, signal?: AbortSignal): Promise<UiEventsResponse> {
    this.prune()
    const pending = this.eventsSince(since)
    const boundedWait = Number.isFinite(waitMs) ? Math.max(0, Math.min(waitMs, DEFAULT_WAIT_MS)) : DEFAULT_WAIT_MS
    if (pending.length > 0 || boundedWait === 0 || signal?.aborted === true) {
      return Promise.resolve({ cursor: this.seq, events: pending })
    }
    return new Promise<UiEventsResponse>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        this.waiters.delete(finish)
        this.prune()
        resolve({ cursor: this.seq, events: this.eventsSince(since) })
      }
      this.waiters.add(finish)
      timer = setTimeout(finish, boundedWait)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  private eventsSince(since: number): UiEvent[] {
    return this.events.filter((event) => event.seq > since)
  }

  private prune(): void {
    const now = Date.now()
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      if (this.events[index]!.expiresAt <= now) this.events.splice(index, 1)
    }
  }
}
