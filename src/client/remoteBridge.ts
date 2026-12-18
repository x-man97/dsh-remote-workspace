import { GUEST_MESSAGE_PREFIX, PICK_CHUNK_BYTES, guestBridgeScript } from '../shared/guestBridge'
import type { LocalPickChunkResponse, LocalPickFile, LocalPickResponse } from '../shared/types'
import { apiPost } from './api'
import { t } from './i18n'

const MAX_ACTIVE_TRANSFERS = 8

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

interface WebviewHandle {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
}

interface Transfer {
  downloadId: string
  name: string
  mediaType: string
  size: number
}

interface GuestMessage {
  type?: unknown
  id?: unknown
  kind?: unknown
  name?: unknown
  mediaType?: unknown
  size?: unknown
  message?: unknown
  multiple?: unknown
  directory?: unknown
}

interface DownloadBeginResponse {
  cancelled: boolean
  downloadId?: string
  path?: string
}

export class GuestBridge {
  private readonly transfers = new Map<string, Transfer>()
  private readonly pendingDownloads = new Map<string, { downloadId: string; name: string }>()
  private picking = false
  private disposed = false

  constructor(
    private readonly webview: WebviewHandle,
    private readonly notify: (message: string) => void,
    private readonly isTrusted: () => boolean,
    private readonly uploadBridge: boolean = false,
  ) {}

  reset(): void {
    const ids = new Set<string>()
    for (const transfer of this.transfers.values()) ids.add(transfer.downloadId)
    for (const pending of this.pendingDownloads.values()) ids.add(pending.downloadId)
    this.transfers.clear()
    this.pendingDownloads.clear()
    for (const downloadId of ids) void this.abortHostDownload(downloadId)
  }

  inject(): void {
    if (this.disposed || !this.isTrusted()) return
    this.webview.executeJavaScript(guestBridgeScript(this.uploadBridge), false).catch(() => {})
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.reset()
  }

  private async evaluate(code: string): Promise<unknown> {
    if (this.disposed) return undefined
    return this.webview.executeJavaScript(code, false)
  }

  private async abortHostDownload(downloadId: string): Promise<void> {
    await apiPost('/remote-bridge/download/abort', { downloadId }).catch(() => {})
  }

  private async cancelGuestTransfer(id: string): Promise<void> {
    await this.evaluate(`window.__drwBridge && window.__drwBridge.cancelPull(${JSON.stringify(id)})`).catch(() => {})
  }

  private async cancelGuestDownloadRequest(id: string): Promise<void> {
    await this.evaluate(`window.__drwBridge && window.__drwBridge.downloadCancel(${JSON.stringify(id)})`).catch(() => {})
  }

  private async cancelGuestPick(id: string): Promise<void> {
    await this.evaluate(`window.__drwBridge && window.__drwBridge.pickCancel(${JSON.stringify(id)})`).catch(() => {})
  }

  handleConsole(args: unknown[]): void {
    if (this.disposed || !this.isTrusted()) return
    let text: string | undefined
    for (const arg of args) {
      if (typeof arg === 'string' && arg.startsWith(GUEST_MESSAGE_PREFIX)) {
        text = arg
        break
      }
      if (arg !== null && typeof arg === 'object') {
        const message = (arg as { message?: unknown }).message
        if (typeof message === 'string' && message.startsWith(GUEST_MESSAGE_PREFIX)) {
          text = message
          break
        }
      }
    }
    if (text === undefined) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text.slice(GUEST_MESSAGE_PREFIX.length))
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object') return
    const message = parsed as GuestMessage
    if (typeof message.id !== 'string') return
    const id = message.id
    if (message.type === 'pick') {
      if (this.picking) {
        void this.cancelGuestPick(id)
        return
      }
      void this.handlePick(id, message.multiple === true, message.directory === true)
      return
    }
    if (message.type === 'download-request') {
      if (this.transfers.has(id) || this.pendingDownloads.has(id)) return
      const name = typeof message.name === 'string' ? message.name : 'download'
      void this.handleDownloadRequest(id, name)
      return
    }
    if (message.type === 'tx-error') {
      const pending = this.pendingDownloads.get(id)
      if (pending !== undefined) {
        this.pendingDownloads.delete(id)
        void this.abortHostDownload(pending.downloadId)
      }
      const detail = typeof message.message === 'string' ? message.message : t('common.unknownError')
      this.notify(t('remoteBridge.downloadFailed', { message: detail }))
      return
    }
    if (message.type !== 'tx-start' || message.kind !== 'download') return
    const pending = this.pendingDownloads.get(id)
    if (pending === undefined || this.transfers.has(id)) return
    if (this.transfers.size >= MAX_ACTIVE_TRANSFERS) {
      this.pendingDownloads.delete(id)
      void this.abortHostDownload(pending.downloadId)
      void this.cancelGuestTransfer(id)
      this.notify(t('remoteBridge.downloadFailed', { message: t('remoteBridge.busy') }))
      return
    }
    const size = typeof message.size === 'number' && Number.isSafeInteger(message.size) && message.size >= 0 ? message.size : 0
    const transfer: Transfer = {
      downloadId: pending.downloadId,
      name: typeof message.name === 'string' && message.name !== '' ? message.name : pending.name,
      mediaType: typeof message.mediaType === 'string' ? message.mediaType : '',
      size,
    }
    this.pendingDownloads.delete(id)
    this.transfers.set(id, transfer)
    void this.pullTransfer(id, transfer)
  }

  private async handleDownloadRequest(id: string, name: string): Promise<void> {
    try {
      const response = await apiPost<DownloadBeginResponse>('/remote-bridge/download/begin', { name })
      if (this.disposed) {
        if (response.downloadId !== undefined) void this.abortHostDownload(response.downloadId)
        return
      }
      if (response.cancelled || response.downloadId === undefined) {
        await this.cancelGuestDownloadRequest(id)
        this.notify(t('remoteBridge.downloadCancelled'))
        return
      }
      this.pendingDownloads.set(id, { downloadId: response.downloadId, name })
      if (typeof response.path === 'string' && response.path !== '') {
        this.notify(t('remoteBridge.downloadingTo', { name, path: response.path }))
      } else {
        this.notify(t('remoteBridge.downloading', { name }))
      }
      const started = await this.evaluate(
        `window.__drwBridge && window.__drwBridge.downloadStart(${JSON.stringify(id)})`,
      )
      if (started !== true) {
        this.pendingDownloads.delete(id)
        await this.abortHostDownload(response.downloadId)
      }
    } catch (error) {
      const pending = this.pendingDownloads.get(id)
      if (pending !== undefined) {
        this.pendingDownloads.delete(id)
        await this.abortHostDownload(pending.downloadId)
      }
      await this.cancelGuestDownloadRequest(id)
      if (!this.disposed) this.notify(t('remoteBridge.downloadFailed', { message: messageOf(error) }))
    }
  }

  private async handlePick(requestId: string, multiple: boolean, directory: boolean): Promise<void> {
    this.picking = true
    try {
      const response = await apiPost<LocalPickResponse>('/remote-bridge/pick', { multiple, directory })
      if (this.disposed) return
      if (response.cancelled || response.pickId === undefined || response.files.length === 0) {
        await this.cancelGuestPick(requestId)
        return
      }
      const files: LocalPickFile[] = response.files
      const begun = await this.evaluate(
        `window.__drwBridge && window.__drwBridge.pickBegin(${JSON.stringify(requestId)}, ${JSON.stringify(files)})`,
      )
      if (begun !== true) return
      for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
        let offset = 0
        for (;;) {
          const chunk = await apiPost<LocalPickChunkResponse>('/remote-bridge/chunk', {
            pickId: response.pickId,
            fileIndex,
            offset,
            length: PICK_CHUNK_BYTES,
          })
          if (this.disposed) return
          const accepted = await this.evaluate(
            `window.__drwBridge && window.__drwBridge.pickChunk(${JSON.stringify(requestId)}, ${fileIndex}, ${JSON.stringify(chunk.data)})`,
          )
          if (accepted !== true) {
            await this.cancelGuestPick(requestId)
            return
          }
          offset = chunk.nextOffset
          if (chunk.eof || chunk.data === '') break
        }
      }
      await this.evaluate(`window.__drwBridge && window.__drwBridge.pickDone(${JSON.stringify(requestId)})`)
    } catch (error) {
      if (!this.disposed) this.notify(messageOf(error))
      await this.cancelGuestPick(requestId)
    } finally {
      this.picking = false
    }
  }

  private async pullTransfer(id: string, transfer: Transfer): Promise<void> {
    let bytes = 0
    let lastProgressAt = 0
    const reportProgress = (): void => {
      const now = Date.now()
      if (now - lastProgressAt < 700) return
      lastProgressAt = now
      if (transfer.size > 0) {
        const percent = Math.min(100, Math.floor((bytes / transfer.size) * 100))
        this.notify(t('remoteBridge.downloadingProgress', { name: transfer.name, percent }))
      } else {
        this.notify(t('remoteBridge.downloadingBytes', { name: transfer.name, size: formatBytes(bytes) }))
      }
    }
    try {
      for (;;) {
        const result = (await this.evaluate(
          `window.__drwBridge && window.__drwBridge.pull(${JSON.stringify(id)})`,
        )) as { data?: unknown; done?: unknown } | null | undefined
        if (this.disposed) {
          await this.abortHostDownload(transfer.downloadId)
          return
        }
        if (result === null || result === undefined || typeof result !== 'object') {
          throw new Error(t('remoteBridge.transferInterrupted'))
        }
        if (typeof result.data === 'string' && result.data !== '') {
          const appended = await apiPost<{ bytes: number }>('/remote-bridge/download/append', {
            downloadId: transfer.downloadId,
            data: result.data,
          })
          bytes = appended.bytes
          reportProgress()
        }
        if (result.done === true) break
        if (typeof result.data !== 'string' || result.data === '') {
          throw new Error(t('remoteBridge.invalidData'))
        }
      }
      const finished = await apiPost<{ path: string; bytes: number }>('/remote-bridge/download/finish', {
        downloadId: transfer.downloadId,
      })
      if (!this.disposed) this.notify(t('remoteBridge.savedTo', { path: finished.path }))
    } catch (error) {
      if (!this.disposed) this.notify(t('remoteBridge.downloadFailed', { message: messageOf(error) }))
      await this.abortHostDownload(transfer.downloadId)
      await this.cancelGuestTransfer(id)
    } finally {
      this.transfers.delete(id)
    }
  }
}
