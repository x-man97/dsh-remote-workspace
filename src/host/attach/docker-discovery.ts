import { execFile } from 'node:child_process'

import type {
  DockerContainerCandidate,
  DockerDiscoveryReason,
  DockerDiscoveryResult,
  AttachSshConfig,
} from '../../shared/types.js'
import type { Translator } from '../i18n.js'
import { SshTransport } from '../ssh/transport.js'
import { shq } from '../util.js'

const MAX_CONTAINERS = 200
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const DOCKER_PS_ARGS = ['ps', '--no-trunc', '--format', '{{json .}}']
const REMOTE_PS_COMMAND = `docker ps --no-trunc --format ${shq('{{json .}}')}`

function cleanMessage(raw: string): string {
  const compact = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(-3)
    .join(' | ')
  return compact.length > 400 ? compact.slice(0, 400) : compact
}

/** Parse the JSON-lines output of `docker ps --format '{{json .}}'` into a small whitelisted shape. */
export function parseDockerPsOutput(raw: string): { containers: DockerContainerCandidate[]; invalidLines: number } {
  const containers: DockerContainerCandidate[] = []
  let invalidLines = 0
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      invalidLines += 1
      continue
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      invalidLines += 1
      continue
    }
    const record = value as Record<string, unknown>
    const str = (key: string): string => (typeof record[key] === 'string' ? (record[key] as string) : '')
    const id = str('ID').trim()
    if (id === '') {
      invalidLines += 1
      continue
    }
    const shortId = id.slice(0, 12)
    const rawName = str('Names').split(',')[0]?.trim() ?? ''
    const name = rawName.replace(/^\/+/, '') || shortId
    containers.push({
      id,
      shortId,
      name,
      image: str('Image'),
      state: str('State'),
      status: str('Status'),
      ports: str('Ports'),
    })
    if (containers.length >= MAX_CONTAINERS) break
  }
  return { containers, invalidLines }
}

function classifyDockerFailure(stderr: string): DockerDiscoveryReason {
  const lower = stderr.toLowerCase()
  if (lower.includes('permission denied')) return 'DOCKER_PERMISSION_DENIED'
  if (
    lower.includes('cannot connect to the docker daemon') ||
    lower.includes('is the docker daemon running') ||
    lower.includes('error during connect') ||
    lower.includes('failed to connect to the docker api') ||
    lower.includes('docker desktop is not running')
  ) {
    return 'DOCKER_DAEMON_UNAVAILABLE'
  }
  return 'DOCKER_SCAN_FAILED'
}

function resultFromOutput(stdout: string): DockerDiscoveryResult {
  const { containers, invalidLines } = parseDockerPsOutput(stdout)
  if (invalidLines > 0 && containers.length === 0) {
    return { available: false, containers: [], reason: 'DOCKER_SCAN_FAILED', message: 'unexpected output from docker ps' }
  }
  return { available: true, containers }
}

/** Scan running containers on this machine via the local `docker` CLI (fixed argv, no shell). */
export function discoverLocalDockerContainers(): Promise<DockerDiscoveryResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        'docker',
        DOCKER_PS_ARGS,
        { timeout: 5000, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error !== null && error !== undefined) {
            const errno = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
            if (errno.code === 'ENOENT') {
              resolve({ available: false, containers: [], reason: 'DOCKER_CLI_UNAVAILABLE', message: 'docker CLI not found in PATH' })
              return
            }
            if (errno.killed === true || errno.code === 'ETIMEDOUT' || errno.signal === 'SIGTERM') {
              resolve({ available: false, containers: [], reason: 'DOCKER_TIMEOUT', message: 'docker ps timed out' })
              return
            }
            const detail = cleanMessage(`${stderr ?? ''}\n${error.message}`)
            resolve({
              available: false,
              containers: [],
              reason: classifyDockerFailure(`${stderr ?? ''}\n${error.message}`),
              ...(detail === '' ? {} : { message: detail }),
            })
            return
          }
          resolve(resultFromOutput(stdout))
        },
      )
    } catch (error) {
      resolve({
        available: false,
        containers: [],
        reason: 'DOCKER_SCAN_FAILED',
        message: cleanMessage(error instanceof Error ? error.message : String(error)),
      })
    }
  })
}

export interface RemoteDockerScanOptions {
  ssh: AttachSshConfig
  password?: string
  knownHosts: Record<string, string>
  onNewHostKey: (fingerprint: string) => void
  t: Translator
}

/** Scan running containers in a remote Docker host over a short-lived SSH connection. */
export async function discoverRemoteDockerContainers(options: RemoteDockerScanOptions): Promise<DockerDiscoveryResult> {
  const { ssh, knownHosts, t } = options
  let transport: SshTransport | undefined
  try {
    transport = await SshTransport.connect(
      {
        host: ssh.host,
        port: ssh.port,
        user: ssh.user,
        ...(ssh.identityFile === undefined ? {} : { identityFile: ssh.identityFile }),
        ...(options.password === undefined || options.password === '' ? {} : { password: options.password }),
      },
      {
        knownHosts,
        t,
        timeoutMs: 10000,
        onNewHostKey: options.onNewHostKey,
      },
    )
  } catch (error) {
    const detail = cleanMessage(error instanceof Error ? error.message : String(error))
    const lower = detail.toLowerCase()
    const authFailed = /auth|password|private key|passphrase|host key|verification|handshake|permission denied/.test(lower)
    return {
      available: false,
      containers: [],
      reason: authFailed ? 'SSH_AUTH_FAILED' : 'SSH_UNREACHABLE',
      ...(detail === '' ? {} : { message: detail }),
    }
  }
  try {
    const result = await transport.runCommand(REMOTE_PS_COMMAND, { timeoutMs: 8000, maxBytes: MAX_OUTPUT_BYTES })
    if (result.timedOut) {
      return { available: false, containers: [], reason: 'DOCKER_TIMEOUT', message: 'remote docker ps timed out' }
    }
    if (result.code !== 0) {
      const raw = result.stderr.trim() !== '' ? result.stderr : result.stdout
      const message = cleanMessage(raw)
      const lower = raw.toLowerCase()
      const reason: DockerDiscoveryReason =
        /docker: not found|not found in \$path|executable file not found/.test(lower)
          ? 'DOCKER_CLI_UNAVAILABLE'
          : classifyDockerFailure(raw)
      return { available: false, containers: [], reason, ...(message === '' ? {} : { message }) }
    }
    return resultFromOutput(result.stdout)
  } catch (error) {
    return {
      available: false,
      containers: [],
      reason: 'DOCKER_SCAN_FAILED',
      message: cleanMessage(error instanceof Error ? error.message : String(error)),
    }
  } finally {
    try {
      transport.end()
    } catch {
      // ignore
    }
  }
}
