import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

import type { LocalPickChunkResponse, LocalPickFile, LocalPickResponse } from '../shared/types.js'
import { ServiceError } from './errors.js'
import type { Translator } from './i18n.js'
import { decodeBase64Lines, isMacCancel, runPowerShellScript, runProcess, splitOutputLines } from './local-dialog.js'

const SESSION_TTL_MS = 10 * 60 * 1000
const MAX_CHUNK_BYTES = 512 * 1024

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/typescript',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
}

export function mimeTypeForName(name: string): string {
  const extension = extname(name).slice(1).toLowerCase()
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream'
}

interface PickSession {
  files: { path: string; info: LocalPickFile }[]
  timer: NodeJS.Timeout
}

interface DialogRequest {
  prompt: string
  multiple: boolean
  directory: boolean
}

const MAC_SCRIPT = [
  'on run argv',
  '  set promptText to item 1 of argv',
  '  if item 2 of argv is "dir" then',
  '    return POSIX path of (choose folder with prompt promptText)',
  '  end if',
  '  if item 3 of argv is "1" then',
  '    set chosen to choose file with prompt promptText with multiple selections allowed',
  '    set output to ""',
  '    repeat with itemFile in chosen',
  '      set output to output & (POSIX path of itemFile) & linefeed',
  '    end repeat',
  '    return output',
  '  end if',
  '  return POSIX path of (choose file with prompt promptText)',
  'end run',
]

const WIN_SCRIPT = [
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
  '$title = $env:DRW_PICK_PROMPT',
  '$multiple = $env:DRW_PICK_MULTIPLE -eq "1"',
  '$directory = $env:DRW_PICK_DIRECTORY -eq "1"',
  'if ($directory) {',
  '  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
  '  $dlg.Description = $title',
  '  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine([Convert]::ToBase64String($utf8.GetBytes($dlg.SelectedPath))) }',
  '} else {',
  '  $dlg = New-Object System.Windows.Forms.OpenFileDialog',
  '  $dlg.Title = $title',
  '  $dlg.Multiselect = $multiple',
  '  $dlg.CheckFileExists = $true',
  '  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.FileNames | ForEach-Object { [Console]::Out.WriteLine([Convert]::ToBase64String($utf8.GetBytes($_))) } }',
  '}',
  '$owner.Close()',
  '$owner.Dispose()',
].join('\n')

export class LocalFilePicker {
  private active = false
  private activeChild: ChildProcess | undefined
  private readonly sessions = new Map<string, PickSession>()

  dispose(): void {
    this.activeChild?.kill()
    this.activeChild = undefined
    for (const session of this.sessions.values()) clearTimeout(session.timer)
    this.sessions.clear()
  }

  private trackChild = (child: ChildProcess | undefined): void => {
    this.activeChild = child
  }

  private async runDialog(request: DialogRequest, t: Translator): Promise<string[] | null> {
    if (process.platform === 'darwin') {
      const result = await runProcess(
        '/usr/bin/osascript',
        [
          ...MAC_SCRIPT.flatMap((line) => ['-e', line]),
          '--',
          request.prompt,
          request.directory ? 'dir' : 'file',
          request.multiple ? '1' : '0',
        ],
        { track: this.trackChild },
      )
      if (result.missing) throw new ServiceError('PICK_UNSUPPORTED', t('error.pickUnsupported'))
      if (result.code !== 0) {
        if (isMacCancel(result)) return null
        throw new ServiceError(
          'PICK_FAILED',
          t('error.pickFailed', { message: result.stderr.trim() || result.error?.message || `osascript exit ${result.code}` }),
        )
      }
      return splitOutputLines(result.stdout)
    }
    if (process.platform === 'win32') {
      const env = {
        ...process.env,
        DRW_PICK_PROMPT: request.prompt,
        DRW_PICK_MULTIPLE: request.multiple ? '1' : '0',
        DRW_PICK_DIRECTORY: request.directory ? '1' : '0',
      }
      const result = await runPowerShellScript(WIN_SCRIPT, env, this.trackChild)
      if (result.missing) throw new ServiceError('PICK_UNSUPPORTED', t('error.pickUnsupported'))
      if (result.code !== 0 && result.error !== undefined) {
        throw new ServiceError(
          'PICK_FAILED',
          t('error.pickFailed', { message: result.stderr.trim() || result.error.message }),
        )
      }
      return decodeBase64Lines(result.stdout)
    }
    const commands: { command: string; args: string[] }[] = request.directory
      ? [
          { command: 'zenity', args: ['--file-selection', '--directory', '--title', request.prompt] },
          { command: 'kdialog', args: ['--title', request.prompt, '--getexistingdirectory', '.'] },
        ]
      : [
          { command: 'zenity', args: ['--file-selection', '--multiple', '--separator=\n', '--title', request.prompt] },
          { command: 'kdialog', args: ['--title', request.prompt, '--getopenfilename', '--multiple', '--separate-output', '.'] },
        ]
    for (const candidate of commands) {
      const result = await runProcess(candidate.command, candidate.args, { track: this.trackChild })
      if (result.missing) continue
      if (result.code === 1 || result.code === 5) return null
      if (result.code !== 0) {
        throw new ServiceError(
          'PICK_FAILED',
          t('error.pickFailed', { message: result.stderr.trim() || result.error?.message || `exit ${result.code}` }),
        )
      }
      return splitOutputLines(result.stdout)
    }
    throw new ServiceError('PICK_UNSUPPORTED', t('error.pickUnsupported'))
  }

  private async collectFiles(paths: string[], directory: boolean): Promise<{ path: string; info: LocalPickFile }[]> {
    const collected: { path: string; info: LocalPickFile }[] = []
    const visit = async (target: string, relative: string): Promise<void> => {
      const stat = await fs.stat(target)
      if (stat.isDirectory()) {
        const entries = await fs.readdir(target, { withFileTypes: true })
        entries.sort((left, right) => left.name.localeCompare(right.name))
        for (const entry of entries) {
          if (entry.name === '.' || entry.name === '..') continue
          const child = join(target, entry.name)
          if (entry.isDirectory()) await visit(child, `${relative}/${entry.name}`)
          else if (entry.isFile()) {
            const size = (await fs.stat(child)).size
            collected.push({
              path: child,
              info: {
                name: entry.name,
                type: mimeTypeForName(entry.name),
                size,
                relativePath: `${relative}/${entry.name}`,
              },
            })
          }
        }
        return
      }
      if (!stat.isFile()) return
      const name = basename(target)
      collected.push({ path: target, info: { name, type: mimeTypeForName(name), size: stat.size } })
    }
    for (const target of paths) {
      try {
        if (directory) await visit(target, basename(target))
        else {
          const stat = await fs.stat(target)
          if (!stat.isFile()) continue
          const name = basename(target)
          collected.push({ path: target, info: { name, type: mimeTypeForName(name), size: stat.size } })
        }
      } catch {
        // Ignore entries that disappeared between selection and collection.
      }
    }
    return collected
  }

  async pick(
    options: { prompt: string; multiple: boolean; directory: boolean },
    t: Translator,
  ): Promise<LocalPickResponse> {
    if (this.active) throw new ServiceError('PICK_BUSY', t('error.pickBusy'))
    this.active = true
    try {
      const paths = await this.runDialog(options, t)
      if (paths === null || paths.length === 0) return { cancelled: true, files: [] }
      const files = await this.collectFiles(paths, options.directory)
      if (files.length === 0) return { cancelled: true, files: [] }
      const pickId = randomUUID()
      const timer = setTimeout(() => {
        this.sessions.delete(pickId)
      }, SESSION_TTL_MS)
      timer.unref?.()
      this.sessions.set(pickId, { files, timer })
      while (this.sessions.size > 16) {
        const oldest = this.sessions.keys().next().value as string | undefined
        if (oldest === undefined || oldest === pickId) break
        const session = this.sessions.get(oldest)
        if (session !== undefined) clearTimeout(session.timer)
        this.sessions.delete(oldest)
      }
      return { cancelled: false, pickId, files: files.map((item) => item.info) }
    } finally {
      this.active = false
      this.activeChild = undefined
    }
  }

  async readChunk(
    pickId: string,
    fileIndex: number,
    offset: number,
    length: number,
    t: Translator,
  ): Promise<LocalPickChunkResponse> {
    const session = this.sessions.get(pickId)
    if (session === undefined) throw new ServiceError('PICK_EXPIRED', t('error.pickNotFound'))
    const file = session.files[fileIndex]
    if (file === undefined) throw new ServiceError('PICK_INVALID', t('error.pickInvalid'))
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
      throw new ServiceError('PICK_INVALID', t('error.pickInvalid'))
    }
    const size = file.info.size
    if (offset >= size) return { data: '', nextOffset: offset, eof: true }
    const take = Math.min(length, MAX_CHUNK_BYTES, size - offset)
    let handle: FileHandle | undefined
    try {
      handle = await fs.open(file.path, 'r')
      const buffer = Buffer.alloc(take)
      const { bytesRead } = await handle.read(buffer, 0, take, offset)
      const nextOffset = offset + bytesRead
      const eof = nextOffset >= size || bytesRead === 0
      return { data: buffer.subarray(0, bytesRead).toString('base64'), nextOffset, eof }
    } catch (error) {
      throw new ServiceError(
        'PICK_READ_FAILED',
        t('error.pickReadFailed', { message: error instanceof Error ? error.message : String(error) }),
      )
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}
