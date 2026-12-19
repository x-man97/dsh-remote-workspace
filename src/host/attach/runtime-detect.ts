import { execFile } from 'node:child_process'
import net from 'node:net'

import type { DockerRuntimeDetectionResult, DockerRuntimeMissingField } from '../../shared/types.js'
import { SshTransport } from '../ssh/transport.js'
import { shq } from '../util.js'

const INSPECT_TIMEOUT_MS = 8000
const LOGS_TIMEOUT_MS = 12000
const INSPECT_MAX_BYTES = 2 * 1024 * 1024
const LOGS_MAX_BYTES = 8 * 1024 * 1024
const LOGS_TAIL = 5000

export function sanitizeDetectDiagnostic(raw: string): string {
  return raw
    .replace(/token=[^\s&"']+/gi, 'token=***')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

interface InspectInfo {
  env: string[]
  startedAt?: string
  running?: boolean
}

function parseInspect(raw: string): InspectInfo | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown
    const item = Array.isArray(parsed) ? parsed[0] : parsed
    if (item === null || typeof item !== 'object') return undefined
    const record = item as {
      Config?: { Env?: unknown }
      State?: { StartedAt?: unknown; Running?: unknown }
    }
    const env = Array.isArray(record.Config?.Env)
      ? record.Config.Env.filter((entry): entry is string => typeof entry === 'string')
      : []
    const startedAtRaw = typeof record.State?.StartedAt === 'string' ? record.State.StartedAt : ''
    const startedAt = startedAtRaw !== '' && !startedAtRaw.startsWith('0001-') ? startedAtRaw : undefined
    return {
      env,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(typeof record.State?.Running === 'boolean' ? { running: record.State.Running } : {}),
    }
  } catch {
    return undefined
  }
}

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || host.startsWith('127.')
}

interface ParsedLaunchLogs {
  dshHome?: string
  token?: string
  targetHost?: string
  targetPort?: number
}

function parseLaunchLogs(raw: string): ParsedLaunchLogs {
  const text = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  let dshHome: string | undefined
  let urlValue: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const homeMatches = [...line.matchAll(/(?:^|[\s\]])DSH_HOME=([^\s"']+)/g)]
    const lastHome = homeMatches[homeMatches.length - 1]
    if (lastHome !== undefined && lastHome[1] !== undefined) {
      dshHome = lastHome[1].replace(/["')]+$/g, '')
    }
    const urlMatches = [...line.matchAll(/dsh web:\s*(https?:\/\/[^\s"']+)/gi)]
    const lastUrl = urlMatches[urlMatches.length - 1]
    if (lastUrl !== undefined && lastUrl[1] !== undefined) {
      urlValue = lastUrl[1].replace(/[),.;]+$/g, '')
    }
  }
  const result: ParsedLaunchLogs = {}
  if (dshHome !== undefined && dshHome !== '') result.dshHome = dshHome
  if (urlValue === undefined) return result
  try {
    const url = new URL(urlValue)
    const token = url.searchParams.get('token')
    if (token !== null && token !== '') result.token = token
    const hostname = url.hostname
    const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    if (Number.isInteger(port) && port > 0 && port <= 65535) result.targetPort = port
    // Printed URLs may be rewritten to a public hostname (--public-url). Only trust an IP literal as
    // the in-container target address; otherwise keep the form's 127.0.0.1 default.
    const bareHost = hostname.replace(/^\[|\]$/g, '')
    if (!isLoopback(hostname) && net.isIP(bareHost) !== 0) result.targetHost = hostname
  } catch {
    // no usable launch URL
  }
  return result
}

interface DockerCommandOutcome {
  ok: boolean
  stdout: string
  stderr: string
  message?: string
}

function runLocalDocker(args: string[], timeoutMs: number, maxBuffer: number): Promise<DockerCommandOutcome> {
  return new Promise((resolve) => {
    try {
      execFile(
        'docker',
        args,
        { timeout: timeoutMs, maxBuffer, windowsHide: true, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error !== null && error !== undefined) {
            const errno = error as NodeJS.ErrnoException & { killed?: boolean }
            const reason =
              errno.code === 'ENOENT'
                ? 'docker CLI not found in PATH'
                : errno.killed === true || errno.code === 'ETIMEDOUT'
                  ? 'docker command timed out'
                  : sanitizeDetectDiagnostic(`${stderr ?? ''} ${error.message}`)
            resolve({ ok: false, stdout: stdout ?? '', stderr: stderr ?? '', message: reason })
            return
          }
          resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' })
        },
      )
    } catch (error) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        message: sanitizeDetectDiagnostic(error instanceof Error ? error.message : String(error)),
      })
    }
  })
}

async function runLocalDetection(container: string): Promise<DockerRuntimeDetectionResult> {
  const missing: DockerRuntimeMissingField[] = []
  const inspect = await runLocalDocker(['inspect', container], INSPECT_TIMEOUT_MS, INSPECT_MAX_BYTES)
  if (!inspect.ok) {
    return {
      found: false,
      missing: ['token', 'dshHome'],
      ...(inspect.message === undefined ? {} : { message: inspect.message }),
    }
  }
  const info = parseInspect(inspect.stdout)
  if (info === undefined) {
    return { found: false, missing: ['token', 'dshHome'], message: 'unexpected output from docker inspect' }
  }
  if (info.running === false) {
    return { found: false, missing: ['token', 'dshHome'], message: 'container is not running' }
  }
  let dshHome = info.env
    .map((entry) => /^DSH_HOME=(.+)$/.exec(entry)?.[1])
    .find((value): value is string => value !== undefined && value !== '')
  const logArgs = ['logs', '--tail', String(LOGS_TAIL)]
  if (info.startedAt !== undefined) logArgs.push('--since', info.startedAt)
  logArgs.push(container)
  const logs = await runLocalDocker(logArgs, LOGS_TIMEOUT_MS, LOGS_MAX_BYTES)
  if (!logs.ok) missing.push('token')
  const parsed = logs.ok ? parseLaunchLogs(`${logs.stdout}\n${logs.stderr}`) : {}
  if (dshHome === undefined) dshHome = parsed.dshHome
  if (dshHome === undefined || dshHome === '') missing.push('dshHome')
  if (parsed.token === undefined) missing.push('token')
  const found = parsed.token !== undefined
  return {
    found,
    ...(parsed.token === undefined ? {} : { token: parsed.token }),
    ...(dshHome === undefined || dshHome === '' ? {} : { dshHome }),
    ...(parsed.targetHost === undefined ? {} : { targetHost: parsed.targetHost }),
    ...(parsed.targetPort === undefined ? {} : { targetPort: parsed.targetPort }),
    missing,
    ...(logs.ok
      ? found
        ? {}
        : { message: 'no DSH launch URL was found in the current container run logs' }
      : { message: logs.message ?? 'docker logs failed' }),
  }
}

export interface RemoteRuntimeDetectOptions {
  ssh: {
    host: string
    port: number
    user: string
    identityFile?: string
  }
  password?: string
  knownHosts: Record<string, string>
  onNewHostKey: (fingerprint: string) => void
  t: Parameters<typeof SshTransport.connect>[1]['t']
}

/** Read-only detection of DSH_HOME/token from a running remote Docker container over a short SSH connection. */
export async function detectRemoteDockerRuntime(
  container: string,
  options: RemoteRuntimeDetectOptions,
): Promise<DockerRuntimeDetectionResult> {
  let transport: SshTransport
  try {
    transport = await SshTransport.connect(
      {
        host: options.ssh.host,
        port: options.ssh.port,
        user: options.ssh.user,
        ...(options.ssh.identityFile === undefined ? {} : { identityFile: options.ssh.identityFile }),
        ...(options.password === undefined || options.password === '' ? {} : { password: options.password }),
      },
      {
        knownHosts: options.knownHosts,
        t: options.t,
        timeoutMs: 10000,
        onNewHostKey: options.onNewHostKey,
      },
    )
  } catch (error) {
    return {
      found: false,
      missing: ['token', 'dshHome'],
      message: sanitizeDetectDiagnostic(error instanceof Error ? error.message : String(error)),
    }
  }
  try {
    const inspect = await transport.runCommand(`docker inspect ${shq(container)}`, {
      timeoutMs: INSPECT_TIMEOUT_MS,
      maxBytes: INSPECT_MAX_BYTES,
    })
    if (inspect.timedOut) return { found: false, missing: ['token', 'dshHome'], message: 'docker inspect timed out' }
    if (inspect.code !== 0) {
      return {
        found: false,
        missing: ['token', 'dshHome'],
        message: sanitizeDetectDiagnostic(`${inspect.stderr} ${inspect.stdout}`) || 'docker inspect failed',
      }
    }
    const info = parseInspect(inspect.stdout)
    if (info === undefined) {
      return { found: false, missing: ['token', 'dshHome'], message: 'unexpected output from docker inspect' }
    }
    if (info.running === false) {
      return { found: false, missing: ['token', 'dshHome'], message: 'container is not running' }
    }
    let dshHome = info.env
      .map((entry) => /^DSH_HOME=(.+)$/.exec(entry)?.[1])
      .find((value): value is string => value !== undefined && value !== '')
    let logCommand = `docker logs --tail ${LOGS_TAIL}`
    if (info.startedAt !== undefined) logCommand += ` --since ${shq(info.startedAt)}`
    logCommand += ` ${shq(container)}`
    const logs = await transport.runCommand(logCommand, {
      timeoutMs: LOGS_TIMEOUT_MS,
      maxBytes: LOGS_MAX_BYTES,
    })
    const missing: DockerRuntimeMissingField[] = []
    let parsed: ParsedLaunchLogs = {}
    const logsOk = !logs.timedOut && logs.code === 0
    if (logsOk) parsed = parseLaunchLogs(`${logs.stdout}\n${logs.stderr}`)
    if (dshHome === undefined) dshHome = parsed.dshHome
    if (dshHome === undefined || dshHome === '') missing.push('dshHome')
    if (parsed.token === undefined) missing.push('token')
    const found = parsed.token !== undefined
    return {
      found,
      ...(parsed.token === undefined ? {} : { token: parsed.token }),
      ...(dshHome === undefined || dshHome === '' ? {} : { dshHome }),
      ...(parsed.targetHost === undefined ? {} : { targetHost: parsed.targetHost }),
      ...(parsed.targetPort === undefined ? {} : { targetPort: parsed.targetPort }),
      missing,
      ...(logsOk
        ? found
          ? {}
          : { message: 'no DSH launch URL was found in the current container run logs' }
        : { message: logs.timedOut ? 'docker logs timed out' : sanitizeDetectDiagnostic(`${logs.stderr} ${logs.stdout}`) || 'docker logs failed' }),
    }
  } catch (error) {
    return {
      found: false,
      missing: ['token', 'dshHome'],
      message: sanitizeDetectDiagnostic(error instanceof Error ? error.message : String(error)),
    }
  } finally {
    try {
      transport.end()
    } catch {
      // ignore
    }
  }
}

export { runLocalDetection as detectLocalDockerRuntime, parseLaunchLogs as parseDockerLaunchLogs, parseInspect as parseDockerInspect }
