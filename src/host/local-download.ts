import { randomUUID } from 'node:crypto'
import { createWriteStream, promises as fs, type WriteStream } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'

import { ServiceError } from './errors.js'
import type { Translator } from './i18n.js'
import {
  decodeBase64Lines,
  encodePowerShell,
  isMacCancel,
  runPowerShellScript,
  runProcess,
  splitOutputLines,
  type ProcessResult,
} from './local-dialog.js'

const SESSION_TTL_MS = 30 * 60 * 1000
const MAX_NAME_LENGTH = 180

export interface SaveDialogRequest {
  name: string
  prompt: string
}

export interface DownloadDialog {
  chooseSavePath(request: SaveDialogRequest, t: Translator): Promise<string | null>
}

export interface DownloadBeginResult {
  cancelled: boolean
  downloadId?: string
  path?: string
}

export interface DownloadFinishResult {
  path: string
  bytes: number
}

interface DownloadSession {
  id: string
  path: string
  tempPath: string
  stream: WriteStream
  bytes: number
  timer?: NodeJS.Timeout
  error?: Error
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function downloadsDirectory(): string {
  return join(homedir(), 'Downloads')
}

export function sanitizeDownloadName(name: string): string {
  let clean = (name || '').replace(/[\u0000-\u001f]/gu, '').replace(/[\\/]/gu, '_')
  clean = clean.replace(/[<>:"|?*]/gu, '_').replace(/[. ]+$/gu, '').trim()
  if (clean === '' || clean === '.' || clean === '..') clean = 'download'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(clean)) clean = `_${clean}`
  if (clean.length > MAX_NAME_LENGTH) {
    const extension = extname(clean).slice(0, 32)
    clean = clean.slice(0, MAX_NAME_LENGTH - extension.length) + extension
  }
  return clean
}

async function uniqueDownloadsPath(name: string): Promise<string> {
  const directory = downloadsDirectory()
  await fs.mkdir(directory, { recursive: true }).catch(() => {})
  const clean = sanitizeDownloadName(name)
  const extension = extname(clean)
  const stem = clean.slice(0, clean.length - extension.length) || 'download'
  for (let index = 0; index < 10000; index += 1) {
    const candidate = join(directory, index === 0 ? clean : `${stem} (${index})${extension}`)
    try {
      await fs.access(candidate)
    } catch {
      return candidate
    }
  }
  return join(directory, `${stem} (${Date.now()})${extension}`)
}

const MAC_SAVE_SCRIPT = [
  'on run argv',
  '  set promptText to item 1 of argv',
  '  set defaultName to item 2 of argv',
  '  set target to choose file name with prompt promptText default name defaultName default location (path to downloads folder)',
  '  return POSIX path of target',
  'end run',
]

const WIN_SAVE_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false',
  '$owner = New-Object System.Windows.Forms.Form',
  '$owner.TopMost = $true',
  '$owner.ShowInTaskbar = $false',
  "$owner.StartPosition = 'Manual'",
  '$owner.Left = -32000',
  '$owner.Top = -32000',
  '$owner.Width = 1',
  '$owner.Height = 1',
  '$owner.Show()',
  '$dlg = New-Object System.Windows.Forms.SaveFileDialog',
  '$dlg.Title = $env:DRW_SAVE_PROMPT',
  '$dlg.FileName = $env:DRW_SAVE_NAME',
  '$dlg.OverwritePrompt = $true',
  '$dlg.AddExtension = $false',
  '$dlg.ValidateNames = $true',
  '$dlg.CheckPathExists = $true',
  '$downloads = Join-Path $env:USERPROFILE "Downloads"',
  'if (Test-Path $downloads) { $dlg.InitialDirectory = $downloads }',
  'if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine([Convert]::ToBase64String($utf8.GetBytes($dlg.FileName))) }',
  '$owner.Close()',
  '$owner.Dispose()',
].join('\n')

export class NativeDownloadDialog implements DownloadDialog {
  async chooseSavePath(request: SaveDialogRequest, t: Translator): Promise<string | null> {
    const name = sanitizeDownloadName(request.name)
    if (process.platform === 'darwin') {
      const result = await runProcess(
        '/usr/bin/osascript',
        [...MAC_SAVE_SCRIPT.flatMap((line) => ['-e', line]), '--', request.prompt, name],
      )
      if (result.missing) return uniqueDownloadsPath(name)
      if (result.code !== 0) {
        if (isMacCancel(result)) return null
        throw new ServiceError(
          'DOWNLOAD_SAVE_FAILED',
          t('error.downloadSaveFailed', { message: result.stderr.trim() || result.error?.message || `osascript exit ${result.code}` }),
        )
      }
      return splitOutputLines(result.stdout)[0] ?? null
    }
    if (process.platform === 'win32') {
      const env = { ...process.env, DRW_SAVE_PROMPT: request.prompt, DRW_SAVE_NAME: name }
      const result = await runPowerShellScript(WIN_SAVE_SCRIPT, env)
      if (result.missing) return uniqueDownloadsPath(name)
      if (result.code !== 0) {
        if (result.stdout.trim() === '' && result.stderr.trim() === '' && result.error === undefined) return null
        throw new ServiceError(
          'DOWNLOAD_SAVE_FAILED',
          t('error.downloadSaveFailed', { message: result.stderr.trim() || result.error?.message || `powershell exit ${result.code}` }),
        )
      }
      return decodeBase64Lines(result.stdout)[0] ?? null
    }
    await fs.mkdir(downloadsDirectory(), { recursive: true }).catch(() => {})
    const defaultPath = join(downloadsDirectory(), name)
    const commands: { command: string; args: string[] }[] = [
      {
        command: 'zenity',
        args: ['--file-selection', '--save', '--confirm-overwrite', '--title', request.prompt, '--filename', defaultPath],
      },
      { command: 'kdialog', args: ['--title', request.prompt, '--getsavefilename', defaultPath] },
    ]
    for (const candidate of commands) {
      const result: ProcessResult = await runProcess(candidate.command, candidate.args)
      if (result.missing) continue
      if (result.code === 1 || result.code === 5) return null
      if (result.code !== 0) {
        throw new ServiceError(
          'DOWNLOAD_SAVE_FAILED',
          t('error.downloadSaveFailed', { message: result.stderr.trim() || result.error?.message || `exit ${result.code}` }),
        )
      }
      return splitOutputLines(result.stdout)[0] ?? null
    }
    return uniqueDownloadsPath(name)
  }
}

function endAndWait(stream: WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    stream.once('error', onError)
    stream.once('close', onClose)
    stream.end()
  })
}

function destroyAndWait(stream: WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.closed) {
      resolve()
      return
    }
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    timer.unref?.()
    stream.once('close', finish)
    stream.destroy()
  })
}

async function removeTempFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rm(path, { force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt === 3 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) return
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)))
    }
  }
}

export class LocalDownloadService {
  private readonly sessions = new Map<string, DownloadSession>()
  private dialogQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly dialog: DownloadDialog = new NativeDownloadDialog()) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.dialogQueue.then(task, task)
    this.dialogQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private requireSession(downloadId: string, t: Translator): DownloadSession {
    const session = this.sessions.get(downloadId)
    if (session === undefined) throw new ServiceError('DOWNLOAD_UNKNOWN', t('error.downloadNotFound'))
    return session
  }

  private armTimer(session: DownloadSession): void {
    if (session.timer !== undefined) clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      void this.abort(session.id)
    }, SESSION_TTL_MS)
    session.timer.unref?.()
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.timer !== undefined) clearTimeout(session.timer)
      session.stream.destroy()
      void removeTempFile(session.tempPath)
    }
    this.sessions.clear()
  }

  async begin(name: string, t: Translator): Promise<DownloadBeginResult> {
    return this.enqueue(async () => {
      const safeName = sanitizeDownloadName(name)
      let selected: string | null
      try {
        selected = await this.dialog.chooseSavePath({ name: safeName, prompt: t('download.savePrompt') }, t)
      } catch (error) {
        if (error instanceof ServiceError) throw error
        throw new ServiceError('DOWNLOAD_SAVE_FAILED', t('error.downloadSaveFailed', { message: errorMessage(error) }))
      }
      if (selected === null) return { cancelled: true }
      const target = resolve(selected)
      await fs.mkdir(dirname(target), { recursive: true })
      const id = randomUUID()
      const tempPath = join(dirname(target), `.${basename(target)}.drw-part-${randomUUID()}`)
      const stream = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
      const session: DownloadSession = { id, path: target, tempPath, stream, bytes: 0 }
      stream.on('error', (error) => {
        session.error = error
      })
      this.sessions.set(id, session)
      this.armTimer(session)
      return { cancelled: false, downloadId: id, path: target }
    })
  }

  async append(downloadId: string, chunk: Uint8Array, t: Translator): Promise<{ bytes: number }> {
    const session = this.requireSession(downloadId, t)
    if (session.error !== undefined) {
      throw new ServiceError('DOWNLOAD_FAILED', t('error.downloadFailed', { message: session.error.message }))
    }
    if (chunk.byteLength === 0) return { bytes: session.bytes }
    this.armTimer(session)
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const onError = (error: Error): void => {
          if (settled) return
          settled = true
          reject(error)
        }
        session.stream.once('error', onError)
        session.stream.write(chunk, (error?: Error | null) => {
          session.stream.off('error', onError)
          if (settled) return
          settled = true
          if (error !== null && error !== undefined) reject(error)
          else resolve()
        })
      })
    } catch (error) {
      throw new ServiceError('DOWNLOAD_FAILED', t('error.downloadFailed', { message: errorMessage(error) }))
    }
    session.bytes += chunk.byteLength
    return { bytes: session.bytes }
  }

  async finish(downloadId: string, t: Translator): Promise<DownloadFinishResult> {
    const session = this.requireSession(downloadId, t)
    this.sessions.delete(downloadId)
    if (session.timer !== undefined) clearTimeout(session.timer)
    try {
      if (session.error !== undefined) throw session.error
      await endAndWait(session.stream)
      if (session.error !== undefined) throw session.error
      await fs.mkdir(dirname(session.path), { recursive: true })
      await fs.rm(session.path, { force: true })
      await fs.rename(session.tempPath, session.path)
      return { path: session.path, bytes: session.bytes }
    } catch (error) {
      await destroyAndWait(session.stream)
      await removeTempFile(session.tempPath)
      throw new ServiceError('DOWNLOAD_FAILED', t('error.downloadFailed', { message: errorMessage(error) }))
    }
  }

  async abort(downloadId: string): Promise<boolean> {
    const session = this.sessions.get(downloadId)
    if (session === undefined) return false
    this.sessions.delete(downloadId)
    if (session.timer !== undefined) clearTimeout(session.timer)
    await destroyAndWait(session.stream)
    await removeTempFile(session.tempPath)
    return true
  }
}
