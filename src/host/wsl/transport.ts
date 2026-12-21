import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { posix } from 'node:path'

import type { Translator } from '../i18n.js'
import type {
  ExecOptions,
  ExecResult,
  RelayConfig,
  RemoteChannel,
  RemoteDirEntry,
  RemoteFs,
  RemoteStat,
  RemoteTransport,
} from '../transport.js'
import { shq } from '../util.js'
import { openRelayController, RelayController, RELAY_ERROR_PREFIX, RELAY_LISTEN_PREFIX } from './mux.js'
import { WSL_FORWARD_RELAY_SCRIPT } from './forward-relay-script.js'
import { WSL_RELAY_SCRIPT } from './relay-script.js'
import { decodeWslOutput } from './util.js'

const DEFAULT_TIMEOUT_MS = 120000
const DEFAULT_MAX_BYTES = 1024 * 1024
const FS_READ_MAX_BYTES = 512 * 1024 * 1024
const RELAY_START_TIMEOUT_MS = 20000
const FORWARD_LISTEN_PREFIX = 'DRW_FORWARD_LISTENING '
const FORWARD_ERROR_PREFIX = 'DRW_FORWARD_ERROR '

function wslEnv(): NodeJS.ProcessEnv {
  return { ...process.env, WSL_UTF8: '1' }
}

function clampBytes(chunks: Buffer[], chunk: Buffer, budget: { used: number; max: number }): void {
  if (budget.used >= budget.max) return
  const remain = budget.max - budget.used
  const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
  chunks.push(Buffer.from(slice))
  budget.used += slice.length
}

function asChannel(socket: net.Socket): RemoteChannel {
  const candidate = socket as net.Socket & { close?: () => void }
  if (typeof candidate.close !== 'function') {
    candidate.close = (): void => {
      socket.destroy()
    }
  }
  return candidate as unknown as RemoteChannel
}

function wrapBase64(buffer: Buffer): string {
  if (buffer.length === 0) return ''
  return buffer.toString('base64').replace(/(.{76})/g, '$1\n')
}

interface RelayEntry {
  controller: RelayController
  child: ChildProcess
}

interface ForwardRelayEntry {
  child: ChildProcess
  port: number
}

class WslFs implements RemoteFs {
  constructor(
    private readonly run: (script: string, options?: ExecOptions) => Promise<ExecResult>,
  ) {}

  private static failure(op: string, result: ExecResult): Error {
    const detail = `${result.stderr}\n${result.stdout}`.trim().slice(-1200)
    return new Error(detail !== '' ? detail : `WSL ${op} failed (exit ${result.code})`)
  }

  async readFile(path: string): Promise<Buffer> {
    const result = await this.run(`base64 < ${shq(path)}`, {
      timeoutMs: 180000,
      maxBytes: FS_READ_MAX_BYTES,
    })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('readFile', result)
    return Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64')
  }

  async writeFile(path: string, content: string | Buffer, mode = 0o600): Promise<void> {
    const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
    const script = [
      'set -e',
      `base64 -d > ${shq(path)} <<'DRW_B64_EOF'`,
      wrapBase64(buffer),
      'DRW_B64_EOF',
      `chmod ${mode.toString(8)} ${shq(path)}`,
    ].join('\n')
    const result = await this.run(script, { timeoutMs: 300000, maxBytes: 4 * 1024 * 1024 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('writeFile', result)
  }

  async stat(path: string): Promise<RemoteStat | undefined> {
    const script = [
      `P=${shq(path)}`,
      'if [ -d "$P" ]; then echo D',
      'elif [ -e "$P" ] || [ -L "$P" ]; then echo F',
      'else exit 0; fi',
      `stat -c '%s %Y' "$P" 2>/dev/null || echo '0 0'`,
    ].join('\n')
    const result = await this.run(script, { timeoutMs: 20000 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('stat', result)
    const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    const type = lines[0]
    if (type !== 'D' && type !== 'F') return undefined
    const [sizeText = '0', mtimeText = '0'] = (lines[1] ?? '').split(' ')
    const size = Number(sizeText)
    const mtime = Number(mtimeText)
    return {
      size: Number.isFinite(size) ? size : 0,
      mtime: Number.isFinite(mtime) ? mtime * 1000 : 0,
      isDirectory: type === 'D',
      isFile: type === 'F',
    }
  }

  async readdir(path: string): Promise<RemoteDirEntry[]> {
    const script = [
      `cd ${shq(path)} 2>/dev/null || exit 1`,
      'for name in * .[!.]* ..?*; do',
      '  [ -e "$name" ] || [ -L "$name" ] || continue',
      '  if [ -d "$name" ]; then',
      `    printf 'D|0|%s\\n' "$name"`,
      '  else',
      `    size=$(wc -c < "$name" 2>/dev/null || echo 0)`,
      `    printf 'F|%s|%s\\n' "$size" "$name"`,
      '  fi',
      'done',
    ].join('\n')
    const result = await this.run(script, { timeoutMs: 30000, maxBytes: 4 * 1024 * 1024 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('readdir', result)
    const entries: RemoteDirEntry[] = []
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line === '') continue
      const kind = line[0]
      const first = line.indexOf('|')
      const second = first === -1 ? -1 : line.indexOf('|', first + 1)
      if (first === -1 || second === -1) continue
      const size = Number(line.slice(first + 1, second))
      entries.push({
        name: line.slice(second + 1),
        isDirectory: kind === 'D',
        size: Number.isFinite(size) ? size : 0,
      })
    }
    return entries
  }

  async mkdir(path: string): Promise<void> {
    const result = await this.run(`mkdir ${shq(path)}`, { timeoutMs: 20000 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('mkdir', result)
  }

  async unlink(path: string): Promise<void> {
    const result = await this.run(`rm -f ${shq(path)}`, { timeoutMs: 20000 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('unlink', result)
  }

  async rename(from: string, to: string): Promise<void> {
    const result = await this.run(`mv -f ${shq(from)} ${shq(to)}`, { timeoutMs: 20000 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('rename', result)
  }

  async chmod(path: string, mode: number): Promise<void> {
    const result = await this.run(`chmod ${mode.toString(8)} ${shq(path)}`, { timeoutMs: 20000 })
    if (result.timedOut || result.code !== 0) throw WslFs.failure('chmod', result)
  }

  async putFile(localPath: string, remotePath: string, mode = 0o600): Promise<void> {
    const data = await readFile(localPath)
    await this.writeFile(remotePath, data, mode)
  }

  close(): void {
    // stateless: every operation is an ephemeral wsl.exe invocation
  }
}

/**
 * Remote transport backed by `wsl.exe`: executes POSIX shell inside a local WSL
 * distribution, so Windows DSH can use WSL as a remote target without sshd.
 * Control-plane TCP forwarding relies on WSL localhost forwarding (Windows -> WSL);
 * reverse forwarding is multiplexed over that same direction via an in-distro Node relay.
 */
export class WslTransport implements RemoteTransport {
  readonly kind = 'wsl' as const
  private closed = false
  private homeDir = ''
  private fsPromise: Promise<WslFs> | undefined
  private relayConfig: RelayConfig | undefined
  private readonly relays = new Map<number, RelayEntry>()
  private readonly forwardRelays = new Map<string, ForwardRelayEntry>()
  private readonly children = new Set<ChildProcess>()
  private readonly writtenScripts = new Set<string>()

  private constructor(
    readonly distro: string,
    private readonly t: Translator,
  ) {}

  static async connect(distro: string, t: Translator, signal?: AbortSignal): Promise<WslTransport> {
    const transport = new WslTransport(distro, t)
    const onAbort = (): void => {
      transport.end()
    }
    if (signal?.aborted === true) throw new Error(t('wsl.error.connectFailed', { distro, message: 'aborted' }))
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await transport.run('echo "$HOME"', { timeoutMs: 30000 })
      const home = result.stdout.trim().split(/\r?\n/).pop()?.trim() ?? ''
      if (result.timedOut || result.code !== 0 || !home.startsWith('/')) {
        const detail = `${result.stderr}\n${result.stdout}`.trim().slice(-400)
        throw new Error(t('wsl.error.connectFailed', { distro, message: detail || t('common.unknown') }))
      }
      transport.homeDir = home
      return transport
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  configureRelay(config: RelayConfig): void {
    this.relayConfig = config
  }

  private spawnWsl(args: string[], options: { pipeStdin?: boolean } = {}): ChildProcess {
    return spawn('wsl.exe', ['-d', this.distro, '--', ...args], {
      windowsHide: true,
      env: wslEnv(),
      stdio: [options.pipeStdin === false ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
  }

  /** Run a shell script inside the distro (script is fed to `sh -s` on stdin). */
  private run(script: string, options: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        child = this.spawnWsl(['sh', '-s'])
      } catch (error) {
        reject(new Error(this.t('wsl.error.execFailed', { message: error instanceof Error ? error.message : String(error) })))
        return
      }
      this.children.add(child)
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      const stdoutBudget = { used: 0, max: maxBytes }
      const stderrBudget = { used: 0, max: maxBytes }
      let timedOut = false
      let settled = false
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.children.delete(child)
        fn()
      }
      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill()
        } catch {
          // ignore
        }
        // Do not let a stuck wsl.exe client hang the operation forever.
        const fallback = setTimeout(() => {
          settle(() =>
            resolve({
              code: -1,
              stdout: decodeWslOutput(Buffer.concat(stdout)),
              stderr: decodeWslOutput(Buffer.concat(stderr)),
              timedOut: true,
            }),
          )
        }, 3000)
        fallback.unref?.()
      }, timeoutMs)
      timer.unref?.()
      child.once('error', (error) => {
        settle(() => reject(new Error(this.t('wsl.error.execFailed', { message: error.message }))))
      })
      child.stdout?.on('data', (chunk: Buffer) => clampBytes(stdout, chunk, stdoutBudget))
      child.stderr?.on('data', (chunk: Buffer) => clampBytes(stderr, chunk, stderrBudget))
      child.once('close', (code: number | null) => {
        settle(() =>
          resolve({
            code: typeof code === 'number' ? code : -1,
            stdout: decodeWslOutput(Buffer.concat(stdout)),
            stderr: decodeWslOutput(Buffer.concat(stderr)),
            timedOut,
          }),
        )
      })
      if (child.stdin !== null) {
        child.stdin.on('error', () => undefined)
        child.stdin.end(`cd "$HOME" 2>/dev/null || true\n${script}\n`)
      }
    })
  }

  runCommand(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return this.run(command, options)
  }

  async runChecked(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const result = await this.runCommand(command, options)
    if (!result.timedOut && result.code === 0) return result
    const tail = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/).slice(-8).join('\n')
    const reason = result.timedOut
      ? this.t('ssh.error.commandTimeout', { ms: options.timeoutMs ?? DEFAULT_TIMEOUT_MS })
      : this.t('ssh.error.exitCode', { code: result.code })
    throw new Error(this.t('ssh.error.commandFailed', { reason, detail: tail.slice(0, 1200) }))
  }

  sftp(): Promise<RemoteFs> {
    if (this.fsPromise === undefined) {
      this.fsPromise = Promise.resolve(new WslFs((script, options) => this.run(script, options)))
    }
    return this.fsPromise
  }

  private connectLoopbackPort(port: number, retryUntil?: number): Promise<RemoteChannel> {
    return new Promise((resolve, reject) => {
      const attempt = (): void => {
        const socket = net.connect({ host: '127.0.0.1', port })
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          socket.destroy()
          reject(new Error(this.t('wsl.error.forwardFailed', { message: 'connect timeout' })))
        }, 20000)
        timer.unref?.()
        socket.once('connect', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(asChannel(socket))
        })
        socket.once('error', (error: NodeJS.ErrnoException) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          socket.destroy()
          if (error.code === 'ECONNREFUSED' && retryUntil !== undefined && Date.now() < retryUntil) {
            const retry = setTimeout(attempt, 100)
            retry.unref?.()
            return
          }
          reject(new Error(this.t('wsl.error.forwardFailed', { message: error.message })))
        })
      }
      attempt()
    })
  }

  private async ensureForwardRelayScript(scriptPath: string): Promise<void> {
    if (this.writtenScripts.has(scriptPath)) return
    await this.runChecked(`mkdir -p ${shq(posix.dirname(scriptPath))}`, { timeoutMs: 20000 })
    const fs = await this.sftp()
    await fs.writeFile(scriptPath, WSL_FORWARD_RELAY_SCRIPT, 0o600)
    this.writtenScripts.add(scriptPath)
  }

  private async ensureForwardRelay(remoteHost: string, remotePort: number): Promise<number> {
    const key = `${remoteHost}:${remotePort}`
    const existing = this.forwardRelays.get(key)
    if (existing !== undefined) return existing.port

    let config: RelayConfig
    let scriptPath: string
    try {
      config = await this.resolveRelayConfig()
      scriptPath = posix.join(posix.dirname(config.scriptPath), 'wsl-forward-relay.cjs')
      await this.ensureForwardRelayScript(scriptPath)
    } catch (error) {
      throw new Error(
        this.t('wsl.error.relayFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
    let child: ChildProcess
    try {
      child = this.spawnWsl(
        [config.nodePath, scriptPath, '--host', remoteHost, '--port', String(remotePort)],
        { pipeStdin: false },
      )
    } catch (error) {
      throw new Error(
        this.t('wsl.error.relayFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
    this.children.add(child)
    let bound: number
    try {
      bound = await new Promise<number>((resolve, reject) => {
        let out = ''
        let err = ''
        let settled = false
        const finish = (error: Error | undefined, port?: number): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error !== undefined) {
            try {
              child.kill()
            } catch {
              // ignore
            }
            this.children.delete(child)
            reject(error)
          } else {
            resolve(port ?? 0)
          }
        }
        const timer = setTimeout(() => finish(new Error('forward relay start timed out')), RELAY_START_TIMEOUT_MS)
        timer.unref?.()
        child.once('error', (error) => finish(new Error(error.message)))
        child.once('close', (code: number | null) => {
          if (settled) return
          const errorLine = err
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.includes(FORWARD_ERROR_PREFIX))
          const detail = err.trim()
          finish(new Error(errorLine ?? (detail !== '' ? detail : `relay exited with code ${code ?? 'unknown'}`)))
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          const text = decodeWslOutput(chunk)
          if (err.length < 4096) err += text
          const line = text.split(/\r?\n/).find((item) => item.includes(FORWARD_ERROR_PREFIX))
          if (line !== undefined) finish(new Error(line.trim()))
        })
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8')
          if (out.length > 8192) out = out.slice(-8192)
          for (const line of out.split(/\r?\n/)) {
            if (!line.startsWith(FORWARD_LISTEN_PREFIX)) continue
            const port = Number(line.slice(FORWARD_LISTEN_PREFIX.length).trim())
            if (Number.isInteger(port) && port > 0) finish(undefined, port)
            break
          }
        })
      })
    } catch (error) {
      try {
        child.kill()
      } catch {
        // ignore
      }
      this.children.delete(child)
      throw new Error(
        this.t('wsl.error.relayFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
    if (child.stdout !== null) {
      child.stdout.removeAllListeners('data')
      child.stdout.resume()
    }
    this.forwardRelays.set(key, { child, port: bound })
    child.once('exit', () => {
      this.children.delete(child)
      const current = this.forwardRelays.get(key)
      if (current?.child === child) this.forwardRelays.delete(key)
    })
    return bound
  }

  async forwardOut(remoteHost: string, remotePort: number): Promise<RemoteChannel> {
    if (this.closed) {
      throw new Error(this.t('wsl.error.forwardFailed', { message: 'transport closed' }))
    }
    if (remoteHost === '127.0.0.1' || remoteHost === 'localhost' || remoteHost === '::1') {
      return this.connectLoopbackPort(remotePort)
    }
    const relayPort = await this.ensureForwardRelay(remoteHost, remotePort)
    return this.connectLoopbackPort(relayPort, Date.now() + 5000)
  }

  /** Stop the WSL-side TCP relay once the local tunnel stops targeting this address. */
  releaseForward(remoteHost: string, remotePort: number): void {
    const key = `${remoteHost}:${remotePort}`
    const entry = this.forwardRelays.get(key)
    if (entry === undefined) return
    this.forwardRelays.delete(key)
    try {
      entry.child.kill()
    } catch {
      // ignore
    }
    this.children.delete(entry.child)
  }

  private async resolveRelayConfig(): Promise<RelayConfig> {
    if (this.relayConfig !== undefined) return this.relayConfig
    const found = await this.runCommand('command -v node 2>/dev/null || true', { timeoutMs: 15000 })
    const nodePath = found.stdout.trim().split(/\r?\n/).pop()?.trim() ?? ''
    if (nodePath === '' || !nodePath.startsWith('/')) {
      throw new Error(this.t('wsl.error.relayNodeMissing'))
    }
    this.relayConfig = {
      nodePath,
      scriptPath: posix.join(this.homeDir, '.dsh-remote-workspace', 'run', 'wsl-relay.cjs'),
    }
    return this.relayConfig
  }

  private async ensureRelayScript(scriptPath: string): Promise<void> {
    if (this.writtenScripts.has(scriptPath)) return
    await this.runChecked(`mkdir -p ${shq(posix.dirname(scriptPath))}`, { timeoutMs: 20000 })
    const fs = await this.sftp()
    await fs.writeFile(scriptPath, WSL_RELAY_SCRIPT, 0o600)
    this.writtenScripts.add(scriptPath)
  }

  async forwardIn(_remoteAddress: string, remotePort: number, onConnect: (channel: RemoteChannel) => void): Promise<number> {
    if (this.closed) throw new Error(this.t('wsl.error.relayFailed', { message: 'transport closed' }))
    let config: RelayConfig
    try {
      config = await this.resolveRelayConfig()
      await this.ensureRelayScript(config.scriptPath)
    } catch (error) {
      throw new Error(this.t('wsl.error.relayFailed', { message: error instanceof Error ? error.message : String(error) }))
    }
    const token = randomBytes(16).toString('hex')
    let child: ChildProcess
    try {
      child = this.spawnWsl([config.nodePath, config.scriptPath, '--port', String(remotePort), '--token', token], {
        pipeStdin: false,
      })
    } catch (error) {
      throw new Error(this.t('wsl.error.relayFailed', { message: error instanceof Error ? error.message : String(error) }))
    }
    this.children.add(child)
    let bound: number
    try {
      bound = await new Promise<number>((resolve, reject) => {
        let out = ''
        let err = ''
        let settled = false
        const finish = (error: Error | undefined, port?: number): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error !== undefined) {
            try {
              child.kill()
            } catch {
              // ignore
            }
            this.children.delete(child)
            reject(error)
          } else {
            resolve(port ?? 0)
          }
        }
        const timer = setTimeout(() => finish(new Error('relay start timed out')), RELAY_START_TIMEOUT_MS)
        timer.unref?.()
        child.once('error', (error) => finish(new Error(error.message)))
        child.once('close', (code: number | null) => {
          if (settled) return
          const errorLine = err
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.includes(RELAY_ERROR_PREFIX))
          const detail = err.trim()
          finish(new Error(errorLine ?? (detail !== '' ? detail : `relay exited with code ${code ?? 'unknown'}`)))
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          const text = decodeWslOutput(chunk)
          if (err.length < 4096) err += text
          const line = text.split(/\r?\n/).find((item) => item.includes(RELAY_ERROR_PREFIX))
          if (line !== undefined) finish(new Error(line.trim()))
        })
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8')
          if (out.length > 8192) out = out.slice(-8192)
          for (const line of out.split(/\r?\n/)) {
            if (!line.startsWith(RELAY_LISTEN_PREFIX)) continue
            const port = Number(line.slice(RELAY_LISTEN_PREFIX.length).trim())
            if (Number.isInteger(port) && port > 0) finish(undefined, port)
            break
          }
        })
      })
    } catch (error) {
      throw new Error(this.t('wsl.error.relayFailed', { message: error instanceof Error ? error.message : String(error) }))
    }
    if (child.stdout !== null) {
      child.stdout.removeAllListeners('data')
      child.stdout.resume()
    }
    try {
      const controller = await openRelayController(bound, token, onConnect)
      const entry: RelayEntry = { controller, child }
      this.relays.set(bound, entry)
      child.once('exit', () => {
        this.children.delete(child)
        const current = this.relays.get(bound)
        if (current?.child === child) {
          this.relays.delete(bound)
          current.controller.close()
        }
      })
      return bound
    } catch (error) {
      try {
        child.kill()
      } catch {
        // ignore
      }
      this.children.delete(child)
      throw new Error(this.t('wsl.error.relayFailed', { message: error instanceof Error ? error.message : String(error) }))
    }
  }

  unforwardIn(_remoteAddress: string, remotePort: number): Promise<void> {
    const entry = this.relays.get(remotePort)
    if (entry === undefined) return Promise.resolve()
    this.relays.delete(remotePort)
    entry.controller.close()
    try {
      entry.child.kill()
    } catch {
      // ignore
    }
    this.children.delete(entry.child)
    return Promise.resolve()
  }

  end(): void {
    if (this.closed) return
    this.closed = true
    for (const entry of this.relays.values()) {
      entry.controller.close()
      try {
        entry.child.kill()
      } catch {
        // ignore
      }
    }
    this.relays.clear()
    this.forwardRelays.clear()
    for (const child of this.children) {
      try {
        child.kill()
      } catch {
        // ignore
      }
    }
    this.children.clear()
  }
}
