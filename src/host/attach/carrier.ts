import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'node:path'
import { posix } from 'node:path'
import { Duplex } from 'node:stream'
import { promisify } from 'node:util'

import type { AttachCarrierConfig, AttachHostRecord } from '../../shared/types.js'
import { SshTransport } from '../ssh/transport.js'
import type { RemoteChannel } from '../transport.js'
import { shq } from '../util.js'
import { DOCKER_RELAY_SCRIPT, DockerExecMux, startLocalDockerRelay } from './docker-exec.js'

const execFileAsync = promisify(execFile)

export interface AttachCarrier {
  readonly kind: AttachCarrierConfig['kind']
  openChannel(targetPort: number): Promise<RemoteChannel>
  close(): Promise<void>
}

export function asRemoteChannel(socket: Duplex): RemoteChannel {
  const candidate = socket as Duplex & { close?: () => void }
  if (typeof candidate.close !== 'function') {
    Object.defineProperty(socket, 'close', {
      value: () => {
        socket.destroy()
      },
      configurable: true,
    })
  }
  return socket as unknown as RemoteChannel
}

class LocalTcpCarrier implements AttachCarrier {
  readonly kind = 'local-tcp' as const

  openChannel(targetPort: number): Promise<RemoteChannel> {
    return new Promise<RemoteChannel>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: targetPort })
      const onError = (error: Error): void => {
        socket.removeListener('connect', onConnect)
        reject(error)
      }
      const onConnect = (): void => {
        socket.removeListener('error', onError)
        socket.setNoDelay(true)
        // Keep an error listener so late socket errors never become uncaught exceptions.
        socket.on('error', () => {
          socket.destroy()
        })
        resolve(asRemoteChannel(socket))
      }
      socket.once('error', onError)
      socket.once('connect', onConnect)
    })
  }

  async close(): Promise<void> {
    // No listener or child process owned by this carrier; Tunnel closes its sockets.
  }
}

class SshTcpCarrier implements AttachCarrier {
  readonly kind = 'ssh-tcp' as const

  constructor(
    private readonly ssh: SshTransport,
    private readonly targetHost: string,
  ) {}

  openChannel(targetPort: number): Promise<RemoteChannel> {
    return this.ssh.forwardOut(this.targetHost, targetPort)
  }

  async close(): Promise<void> {
    // The SSH transport is owned (and closed) by the attach session.
  }
}

class LocalDockerExecCarrier implements AttachCarrier {
  readonly kind = 'docker-exec' as const

  constructor(private readonly relay: { mux: DockerExecMux; stream: Duplex }) {}

  openChannel(targetPort: number): Promise<RemoteChannel> {
    return this.relay.mux.openChannel(targetPort)
  }

  async close(): Promise<void> {
    this.relay.mux.close()
  }
}

class RemoteDockerExecCarrier implements AttachCarrier {
  readonly kind = 'docker-exec' as const

  constructor(private readonly mux: DockerExecMux) {}

  openChannel(targetPort: number): Promise<RemoteChannel> {
    return this.mux.openChannel(targetPort)
  }

  async close(): Promise<void> {
    this.mux.close()
  }
}

function dockerExecCommand(container: string, nodePath: string, targetHost: string): string {
  return `docker exec -i -e ${shq(`DRW_RELAY_HOST=${targetHost}`)} ${shq(container)} ${shq(nodePath)} -e ${shq(DOCKER_RELAY_SCRIPT)}`
}

async function startRemoteDockerRelay(
  ssh: SshTransport,
  container: string,
  nodePath: string,
  targetHost: string,
): Promise<DockerExecMux> {
  const channel = await ssh.openExec(dockerExecCommand(container, nodePath, targetHost))
  let stderr = ''
  const stderrStream = (channel as unknown as { stderr?: NodeJS.ReadableStream }).stderr
  stderrStream?.on('data', (chunk: Buffer | string) => {
    stderr = (stderr + String(chunk)).slice(-2000)
  })
  try {
    return await DockerExecMux.start(channel as unknown as Duplex, { stderrText: () => stderr })
  } catch (error) {
    try {
      channel.close()
    } catch {
      // ignore
    }
    throw error
  }
}

export async function createAttachCarrier(
  record: AttachHostRecord,
  ssh: SshTransport | undefined,
): Promise<AttachCarrier> {
  const carrier = record.carrier
  if (carrier.kind === 'local-tcp') return new LocalTcpCarrier()
  if (carrier.kind === 'ssh-tcp') {
    if (ssh === undefined) throw new Error('SSH transport is not available')
    return new SshTcpCarrier(ssh, carrier.targetHost)
  }
  const nodePath = carrier.nodePath ?? 'node'
  const targetHost = carrier.targetHost ?? '127.0.0.1'
  if (carrier.via === 'local') {
    const relay = await startLocalDockerRelay(carrier.container, nodePath, targetHost)
    return new LocalDockerExecCarrier(relay)
  }
  if (ssh === undefined) throw new Error('SSH transport is not available')
  const mux = await startRemoteDockerRelay(ssh, carrier.container, nodePath, targetHost)
  return new RemoteDockerExecCarrier(mux)
}

/** Read a workspace storage file from the attached instance's DSH_HOME. Best-effort and read-only. */
export async function readAttachDshFile(
  record: AttachHostRecord,
  relativePosixPath: string,
  ssh: SshTransport | undefined,
): Promise<string | undefined> {
  if (record.dshHome === undefined) return undefined
  const carrier = record.carrier
  try {
    if (carrier.kind === 'local-tcp') {
      return await readFile(join(record.dshHome, ...relativePosixPath.split('/')), 'utf8')
    }
    const targetPath = posix.join(record.dshHome, ...relativePosixPath.split('/'))
    if (carrier.kind === 'ssh-tcp') {
      if (ssh === undefined) return undefined
      const sftp = await ssh.sftp()
      return (await sftp.readFile(targetPath)).toString('utf8')
    }
    if (carrier.via === 'local') {
      const result = await execFileAsync('docker', ['exec', carrier.container, 'cat', targetPath], {
        timeout: 8000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      })
      return result.stdout
    }
    if (ssh === undefined) return undefined
    const result = await ssh.runCommand(`docker exec ${shq(carrier.container)} cat ${shq(targetPath)}`, {
      timeoutMs: 8000,
      maxBytes: 8 * 1024 * 1024,
    })
    return result.code === 0 ? result.stdout : undefined
  } catch {
    return undefined
  }
}
