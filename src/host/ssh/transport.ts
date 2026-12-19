import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2'
// ssh2 ships as CommonJS; default import works under NodeNext with esModuleInterop.
import ssh2 from 'ssh2'

import type { Translator } from '../i18n.js'
import type {
  ExecOptions,
  ExecResult,
  RemoteChannel,
  RemoteDirEntry,
  RemoteFs,
  RemoteStat,
  RemoteTransport,
} from '../transport.js'
import { expandTilde } from '../util.js'

const { Client } = ssh2

export type { ExecOptions, ExecResult }

export interface SshTarget {
  host: string
  port: number
  user: string
  identityFile?: string
  password?: string
}

const DEFAULT_IDENTITY_FILES = ['id_ed25519', 'id_ecdsa', 'id_rsa']

function findPrivateKey(identityFile: string | undefined): { key?: Buffer; file?: string } {
  const candidates: string[] = []
  if (identityFile !== undefined && identityFile !== '') candidates.push(expandTilde(identityFile))
  for (const name of DEFAULT_IDENTITY_FILES) candidates.push(join(homedir(), '.ssh', name))
  for (const file of candidates) {
    try {
      if (existsSync(file)) return { key: readFileSync(file), file }
    } catch {
      // try next
    }
  }
  return {}
}

export class SftpFs implements RemoteFs {
  constructor(private readonly sftp: SFTPWrapper) {}

  readFile(path: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.sftp.readFile(path, (error, data) => (error ? reject(error) : resolve(data)))
    })
  }

  writeFile(path: string, content: string | Buffer, mode = 0o600): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.writeFile(path, content, { mode }, (error) => (error ? reject(error) : resolve()))
    })
  }

  stat(path: string): Promise<RemoteStat | undefined> {
    return new Promise((resolve, reject) => {
      this.sftp.stat(path, (error, stats) => {
        if (error) {
          const code = (error as { code?: number }).code
          if (code === 2) resolve(undefined)
          else reject(error)
          return
        }
        resolve({
          size: stats.size,
          mtime: stats.mtime * 1000,
          isDirectory: stats.isDirectory(),
          isFile: stats.isFile(),
        })
      })
    })
  }

  readdir(path: string): Promise<RemoteDirEntry[]> {
    return new Promise((resolve, reject) => {
      this.sftp.readdir(path, (error, list) => {
        if (error) {
          reject(error)
          return
        }
        resolve(
          list.map((entry) => ({
            name: entry.filename,
            isDirectory: entry.attrs.isDirectory(),
            size: entry.attrs.size,
          })),
        )
      })
    })
  }

  mkdir(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.mkdir(path, (error) => {
        if (error !== undefined && error !== null) reject(error)
        else resolve()
      })
    })
  }

  unlink(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.unlink(path, (error) => (error ? reject(error) : resolve()))
    })
  }

  rename(from: string, to: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.rename(from, to, (error) => (error ? reject(error) : resolve()))
    })
  }

  chmod(path: string, mode: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.chmod(path, mode, (error) => (error ? reject(error) : resolve()))
    })
  }

  putFile(localPath: string, remotePath: string, mode = 0o600): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.fastPut(localPath, remotePath, { mode }, (error) => (error ? reject(error) : resolve()))
    })
  }

  close(): void {
    try {
      this.sftp.end()
    } catch {
      // already closed
    }
  }
}

export class SshTransport implements RemoteTransport {
  readonly kind = 'ssh' as const
  private closed = false
  private sftpPromise: Promise<SftpFs> | undefined
  private readonly reverseListeners = new Map<number, (info: { destPort?: number }, accept: () => ClientChannel, rejectConnection: () => void) => void>()

  private constructor(
    private readonly conn: InstanceType<typeof Client>,
    readonly target: SshTarget,
    private readonly t: Translator,
  ) {
    conn.on('close', () => {
      this.closed = true
    })
    conn.on('error', () => {
      this.closed = true
    })
  }

  static connect(
    target: SshTarget,
    options: {
      knownHosts: Record<string, string>
      onNewHostKey?: (fingerprint: string) => void
      timeoutMs?: number
      /** Aborting rejects the pending connect and closes the socket. */
      signal?: AbortSignal
      t: Translator
    },
  ): Promise<SshTransport> {
    return new Promise((resolve, reject) => {
      const conn = new Client()
      const { key } = findPrivateKey(target.identityFile)
      const agent = process.env.SSH_AUTH_SOCK
      const authority = `${target.host}:${target.port}`
      let observedFingerprint: string | undefined
      let settled = false
      const signal = options.signal
      const cleanupSignal = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      function onAbort(): void {
        fail(new Error(options.t('ssh.error.aborted', { authority })))
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        cleanupSignal()
        try {
          conn.end()
        } catch {
          // ignore
        }
        reject(error)
      }
      if (signal?.aborted === true) {
        fail(new Error(options.t('ssh.error.aborted', { authority })))
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const config: ConnectConfig = {
        host: target.host,
        port: target.port,
        username: target.user,
        readyTimeout: options.timeoutMs ?? 15000,
        keepaliveInterval: 10000,
        keepaliveCountMax: 3,
        hostVerifier: (hostKey: Buffer | string) => {
          const buffer = typeof hostKey === 'string' ? Buffer.from(hostKey, 'base64') : hostKey
          const fingerprint = `sha256:${createHash('sha256').update(buffer).digest('base64')}`
          observedFingerprint = fingerprint
          const pinned = options.knownHosts[authority]
          return pinned === undefined || pinned === fingerprint
        },
      }
      if (key !== undefined) config.privateKey = key
      else if (agent !== undefined && agent !== '') config.agent = agent
      if (target.password !== undefined && target.password !== '') {
        config.password = target.password
        config.tryKeyboard = true
        conn.on(
          'keyboard-interactive',
          (_name: string, _instructions: string, _lang: string, prompts: unknown[], finish: (answers: string[]) => void) => {
            finish(prompts.map(() => target.password ?? ''))
          },
        )
      }
      conn.once('ready', () => {
        if (settled) return
        settled = true
        cleanupSignal()
        if (observedFingerprint !== undefined && options.knownHosts[authority] === undefined) {
          options.onNewHostKey?.(observedFingerprint)
        }
        resolve(new SshTransport(conn, target, options.t))
      })
      // Persistent listener: tearing down a half-open connect emits more than one error event
      // ("Timed out while waiting for handshake" then "Connection lost before handshake").
      conn.on('error', (error: Error) => {
        const text = /host.*verif|hash mismatch/i.test(error.message)
          ? options.t('ssh.error.hostKeyMismatch', { authority })
          : options.t('ssh.error.connectFailed', {
              target: `${target.user}@${target.host}:${target.port}`,
              message: error.message,
            })
        fail(new Error(text))
      })
      conn.once('close', () => {
        if (!settled) fail(new Error(options.t('ssh.error.closed', { authority })))
      })
      try {
        conn.connect(config)
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  runCommand(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 120000
      const maxBytes = options.maxBytes ?? 1024 * 1024
      this.conn.exec(command, (error, stream) => {
        if (error !== undefined && error !== null) {
          reject(new Error(this.t('ssh.error.execFailed', { message: error.message })))
          return
        }
        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        let size = 0
        let timedOut = false
        let finished = false
        const append = (target: Buffer[], chunk: Buffer): void => {
          if (size >= maxBytes) return
          const remain = maxBytes - size
          const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
          target.push(slice)
          size += slice.length
        }
        const timer = setTimeout(() => {
          timedOut = true
          try {
            stream.close()
          } catch {
            // ignore
          }
        }, timeoutMs)
        stream.on('data', (chunk: Buffer) => append(stdout, chunk))
        stream.stderr.on('data', (chunk: Buffer) => append(stderr, chunk))
        stream.on('close', (code: number | null | undefined) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          resolve({
            code: typeof code === 'number' ? code : -1,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
            timedOut,
          })
        })
        stream.on('error', (streamError: Error) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          reject(new Error(this.t('ssh.error.streamError', { message: streamError.message })))
        })
      })
    })
  }

  async runChecked(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const result = await this.runCommand(command, options)
    if (!result.timedOut && result.code === 0) return result
    const tail = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/).slice(-8).join('\n')
    const reason = result.timedOut
      ? this.t('ssh.error.commandTimeout', { ms: options.timeoutMs ?? 120000 })
      : this.t('ssh.error.exitCode', { code: result.code })
    throw new Error(this.t('ssh.error.commandFailed', { reason, detail: tail.slice(0, 1200) }))
  }

  sftp(): Promise<SftpFs> {
    if (this.sftpPromise === undefined) {
      this.sftpPromise = new Promise<SftpFs>((resolve, reject) => {
        this.conn.sftp((error, sftp) => {
          if (error !== undefined && error !== null) reject(new Error(this.t('ssh.error.sftpFailed', { message: error.message })))
          else resolve(new SftpFs(sftp))
        })
      })
    }
    return this.sftpPromise
  }

  forwardOut(remoteHost: string, remotePort: number): Promise<RemoteChannel> {
    return new Promise((resolve, reject) => {
      this.conn.forwardOut('127.0.0.1', 0, remoteHost, remotePort, (error, channel) => {
        if (error !== undefined && error !== null) reject(new Error(this.t('ssh.error.forwardFailed', { message: error.message })))
        else resolve(channel as unknown as RemoteChannel)
      })
    })
  }

  /** Open a long-lived SSH exec channel with raw stdio (used by the remote Docker relay). */
  openExec(command: string): Promise<RemoteChannel> {
    return new Promise((resolve, reject) => {
      this.conn.exec(command, (error, channel) => {
        if (error !== undefined && error !== null) reject(new Error(error.message))
        else resolve(channel as unknown as RemoteChannel)
      })
    })
  }

  /**
   * Ask the SSH server to listen on remoteAddress:remotePort and hand each incoming channel
   * to `onConnect` (reverse tunnel, e.g. routing remote pnpm traffic to a local proxy).
   */
  forwardIn(remoteAddress: string, remotePort: number, onConnect: (channel: RemoteChannel) => void): Promise<number> {
    return new Promise((resolve, reject) => {
      let bound = remotePort
      const listener = (
        info: { destPort?: number },
        accept: () => ClientChannel,
        rejectConnection: () => void,
      ): void => {
        if (info.destPort !== bound) {
          rejectConnection()
          return
        }
        let channel: ClientChannel
        try {
          channel = accept()
        } catch {
          rejectConnection()
          return
        }
        onConnect(channel as unknown as RemoteChannel)
      }
      this.conn.on('tcp connection', listener as never)
      this.conn.forwardIn(remoteAddress, remotePort, (error: Error | undefined, port: number) => {
        if (error !== undefined) {
          this.conn.removeListener('tcp connection', listener as never)
          reject(new Error(this.t('ssh.error.forwardInFailed', { message: error.message })))
          return
        }
        if (typeof port === 'number' && port > 0) bound = port
        this.reverseListeners.set(bound, listener)
        resolve(bound)
      })
    })
  }

  /** Stop a reverse forward previously established with `forwardIn`. */
  unforwardIn(remoteAddress: string, remotePort: number): Promise<void> {
    const cleanup = (): void => {
      const listener = this.reverseListeners.get(remotePort)
      if (listener !== undefined) {
        this.conn.removeListener('tcp connection', listener as never)
        this.reverseListeners.delete(remotePort)
      }
    }
    if (this.closed) {
      cleanup()
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const timer = setTimeout(finish, 1000)
      timer.unref?.()
      try {
        this.conn.unforwardIn(remoteAddress, remotePort, () => {
          clearTimeout(timer)
          finish()
        })
      } catch {
        clearTimeout(timer)
        finish()
      }
    })
  }

  end(): void {
    try {
      this.conn.end()
    } catch {
      // ignore
    }
    this.closed = true
    this.reverseListeners.clear()
  }
}
