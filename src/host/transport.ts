import type { Duplex } from 'node:stream'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface ExecOptions {
  timeoutMs?: number
  maxBytes?: number
}

export interface RemoteStat {
  size: number
  mtime: number
  isDirectory: boolean
  isFile: boolean
}

export interface RemoteDirEntry {
  name: string
  isDirectory: boolean
  size: number
}

/** File-transfer surface shared by SFTP (SSH) and shell-backed (WSL) transports. */
export interface RemoteFs {
  readFile(path: string): Promise<Buffer>
  writeFile(path: string, content: string | Buffer, mode?: number): Promise<void>
  stat(path: string): Promise<RemoteStat | undefined>
  readdir(path: string): Promise<RemoteDirEntry[]>
  mkdir(path: string): Promise<void>
  unlink(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  putFile(localPath: string, remotePath: string, mode?: number): Promise<void>
  close(): void
}

/** Duplex channel with an ssh2-style `close()`; both SSH channels and wrapped sockets satisfy it. */
export interface RemoteChannel extends Duplex {
  close(): void
}

export type RemoteTransportKind = 'ssh' | 'wsl'

export interface RelayConfig {
  nodePath: string
  scriptPath: string
}

export interface RemoteTransport {
  readonly kind: RemoteTransportKind
  readonly isClosed: boolean
  runCommand(command: string, options?: ExecOptions): Promise<ExecResult>
  runChecked(command: string, options?: ExecOptions): Promise<ExecResult>
  sftp(): Promise<RemoteFs>
  forwardOut(remoteHost: string, remotePort: number): Promise<RemoteChannel>
  /** WSL only: stop an in-distro relay for a forward target once the local tunnel no longer uses it. */
  releaseForward?(remoteHost: string, remotePort: number): void
  forwardIn(remoteAddress: string, remotePort: number, onConnect: (channel: RemoteChannel) => void): Promise<number>
  unforwardIn(remoteAddress: string, remotePort: number): Promise<void>
  /** WSL only: Node binary + script path used to spawn the in-distro reverse-tunnel relay. */
  configureRelay?(config: RelayConfig): void
  end(): void
}
