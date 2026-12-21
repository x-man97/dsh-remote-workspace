import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { posix, join } from 'node:path'

import type { CredentialMode, RemoteConnectionTarget, Settings } from '../../shared/types.js'
import { REMOTE_NODE_VERSION } from '../../shared/types.js'
import { formatAuthority, stripHostBrackets } from '../../shared/remote-connection.js'
import type { Translator } from '../i18n.js'
import type { RemoteTransport } from '../transport.js'
import { nodeSatisfies, shq } from '../util.js'

export interface RemotePaths {
  remoteHome: string
  root: string
  runtimeDir: string
  homeDir: string
  agentsDir: string
  runDir: string
  logsDir: string
  uploadsDir: string
  backupsDir: string
  profileDir: string
  profileName: string
  runFile: string
  logFile: string
  dshVersion: string
}

export function resolveRemotePaths(remoteHome: string, settings: Settings, dshVersion: string): RemotePaths {
  const rootSetting =
    settings.remoteRoot === '~'
      ? remoteHome
      : settings.remoteRoot.startsWith('~/')
        ? `${remoteHome}${settings.remoteRoot.slice(1)}`
        : settings.remoteRoot
  const root = posix.normalize(rootSetting)
  const homeDir = posix.join(root, 'home')
  const profileName = settings.profileName
  return {
    remoteHome,
    root,
    runtimeDir: posix.join(root, 'runtime'),
    homeDir,
    agentsDir: posix.join(root, 'agents'),
    runDir: posix.join(root, 'run'),
    logsDir: posix.join(root, 'logs'),
    uploadsDir: posix.join(root, 'uploads'),
    backupsDir: posix.join(root, 'backups'),
    profileDir: posix.join(homeDir, 'profiles', profileName),
    profileName,
    runFile: posix.join(root, 'run', 'remote.json'),
    logFile: posix.join(root, 'logs', 'runtime.log'),
    dshVersion,
  }
}

export interface RemoteProbe {
  os: 'Linux' | 'Darwin'
  arch: 'arm64' | 'x64'
  systemNode?: { path: string; version: string; binDir: string }
  systemNpm?: string
  hasCurl: boolean
  hasTar: boolean
}

/** WSL appends Windows PATH entries (/mnt/c/...); drop them so probes never pick Windows .exe tools. */
const PROBE_PATH_SANITIZE = [
  'CLEAN_PATH=""',
  'IFS_OLD="$IFS"',
  'IFS=:',
  'for drw_dir in $PATH; do',
  '  case "$drw_dir" in',
  '    /mnt/[a-zA-Z]|/mnt/[a-zA-Z]/*) ;;',
  '    *) if [ -z "$CLEAN_PATH" ]; then CLEAN_PATH="$drw_dir"; else CLEAN_PATH="$CLEAN_PATH:$drw_dir"; fi ;;',
  '  esac',
  'done',
  'IFS="$IFS_OLD"',
  'export PATH="$CLEAN_PATH"',
].join('\n')

export async function probeRemote(transport: RemoteTransport, t: Translator): Promise<RemoteProbe> {
  const script = [
    PROBE_PATH_SANITIZE,
    'echo "OS=$(uname -s 2>/dev/null || true)"',
    'echo "ARCH=$(uname -m 2>/dev/null || true)"',
    'NODE_BIN=$(command -v node 2>/dev/null || true); echo "NODE_BIN=$NODE_BIN"',
    'if [ -n "$NODE_BIN" ]; then echo "NODE_VER=$($NODE_BIN -v 2>/dev/null || true)"; fi',
    'NPM_BIN=$(command -v npm 2>/dev/null || true); echo "NPM_BIN=$NPM_BIN"',
    'echo "CURL=$(command -v curl 2>/dev/null || true)"',
    'echo "TAR=$(command -v tar 2>/dev/null || true)"',
  ].join('\n')
  const result = await transport.runCommand(script, { timeoutMs: 30000 })
  const values: Record<string, string> = {}
  for (const line of result.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=')
    if (idx > 0) values[line.slice(0, idx)] = line.slice(idx + 1).trim()
  }
  const rawOs = values.OS ?? ''
  const rawArch = values.ARCH ?? ''
  const os = rawOs === 'Linux' ? 'Linux' : rawOs === 'Darwin' ? 'Darwin' : undefined
  if (os === undefined) throw new Error(t('runtime.error.unsupportedOs', { os: rawOs || t('common.unknown') }))
  const arch = rawArch === 'arm64' || rawArch === 'aarch64' ? 'arm64' : rawArch === 'x86_64' || rawArch === 'amd64' ? 'x64' : undefined
  if (arch === undefined) throw new Error(t('runtime.error.unsupportedArch', { arch: rawArch || t('common.unknown') }))
  const nodeBin = values.NODE_BIN ?? ''
  return {
    os,
    arch,
    ...(nodeBin !== '' && (values.NODE_VER ?? '') !== ''
      ? { systemNode: { path: nodeBin, version: values.NODE_VER ?? '', binDir: posix.dirname(nodeBin) } }
      : {}),
    ...(values.NPM_BIN !== undefined && values.NPM_BIN !== '' ? { systemNpm: values.NPM_BIN } : {}),
    hasCurl: (values.CURL ?? '') !== '',
    hasTar: (values.TAR ?? '') !== '',
  }
}

export interface RemoteRuntime {
  version: string
  nodePath: string
  nodeBinDir: string
  npmCommand: string
  appDir: string
  dshBin: string
  pnpmWrapper: string
  runtimeBinDir: string
  nodeSource: 'system' | 'managed'
}

function pathExport(rt: Pick<RemoteRuntime, 'runtimeBinDir' | 'nodeBinDir'>): string {
  return `export PATH=${shq(rt.runtimeBinDir)}:${shq(rt.nodeBinDir)}:/usr/local/bin:/usr/bin:/bin:"$PATH"; `
}

export interface NodeRuntime {
  nodePath: string
  nodeBinDir: string
  npmCommand: string
  nodeSource: 'system' | 'managed'
}

export interface EnsureNodeOptions {
  proxyUrl?: string
  npmRegistry?: string
  /** Node download mirror base URL (layout `<base>/v<version>/<file>`); replaces the built-in sources. */
  nodeMirror?: string
  log: (line: string) => void
  t: Translator
  /** Download the Node archive on the local machine and upload it instead of using curl on the remote. */
  localDownload?: boolean
  /** Set false to suppress "reuse Node" logs (early relay-node preparation for WSL). */
  logReuse?: boolean
  /** Aborting interrupts the download (including the local-download path). */
  signal?: AbortSignal
}

/** Download candidates for the Node archive; a configured mirror replaces the built-in sources. */
export function nodeDownloadUrls(version: string, file: string, mirror?: string): string[] {
  const base = mirror?.trim() ?? ''
  if (base !== '') return [`${base.replace(/\/+$/, '')}/v${version}/${file}`]
  return [`https://nodejs.org/dist/v${version}/${file}`, `https://npmmirror.com/mirrors/node/v${version}/${file}`]
}

async function downloadArchiveLocally(
  url: string,
  dest: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
  const response = await fetch(url, { redirect: 'follow', signal: combined })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  writeFileSync(dest, Buffer.from(await response.arrayBuffer()))
}

/** Ensure a DSH-compatible Node (system or managed download) exists inside the remote. */
export async function ensureNode(
  transport: RemoteTransport,
  paths: RemotePaths,
  probe: RemoteProbe,
  options: EnsureNodeOptions,
): Promise<NodeRuntime> {
  const { t } = options
  const signal = options.signal
  const throwIfAborted = (): void => {
    if (signal?.aborted === true) throw new Error(t('connect.error.aborted'))
  }
  throwIfAborted()
  const satisfies = nodeSatisfies()
  const proxyUrl = options.proxyUrl
  const netLabel = proxyUrl === undefined ? t('network.direct') : t('runtime.net.viaTunnel')
  const proxyPrefix =
    proxyUrl === undefined
      ? ''
      : 'env ' +
        [
          `http_proxy=${shq(proxyUrl)}`,
          `https_proxy=${shq(proxyUrl)}`,
          `HTTP_PROXY=${shq(proxyUrl)}`,
          `HTTPS_PROXY=${shq(proxyUrl)}`,
          `ALL_PROXY=${shq(proxyUrl)}`,
          `all_proxy=${shq(proxyUrl)}`,
          `NO_PROXY=${shq('127.0.0.1,localhost,::1')}`,
          `no_proxy=${shq('127.0.0.1,localhost,::1')}`,
          `npm_config_proxy=${shq(proxyUrl)}`,
          `npm_config_https_proxy=${shq(proxyUrl)}`,
        ].join(' ') +
        ' '
  if (probe.systemNode !== undefined && probe.systemNpm !== undefined && satisfies(probe.systemNode.version)) {
    if (options.logReuse !== false) {
      options.log(t('runtime.log.reuseNode', { version: probe.systemNode.version, path: probe.systemNode.path }))
    }
    return {
      nodePath: probe.systemNode.path,
      nodeBinDir: probe.systemNode.binDir,
      npmCommand: shq(probe.systemNpm),
      nodeSource: 'system',
    }
  }
  const os = probe.os === 'Darwin' ? 'darwin' : 'linux'
  const nodeDirName = `node-v${REMOTE_NODE_VERSION}-${os}-${probe.arch}`
  const nodeDir = posix.join(paths.runtimeDir, nodeDirName)
  const nodePath = posix.join(nodeDir, 'bin', 'node')
  const nodeBinDir = posix.join(nodeDir, 'bin')
  let installed = false
  const check = await transport.runCommand(`test -x ${shq(nodePath)} && ${shq(nodePath)} -v 2>/dev/null || true`, { timeoutMs: 30000 })
  if (satisfies(check.stdout)) installed = true
  if (!installed) {
    if (options.localDownload !== true && !probe.hasCurl) {
      throw new Error(t('runtime.error.noCompatibleNode', { version: REMOTE_NODE_VERSION }))
    }
    const ext = os === 'darwin' ? 'tar.gz' : 'tar.xz'
    const file = `${nodeDirName}.${ext}`
    const mirror = options.nodeMirror?.trim() ?? ''
    const urls = nodeDownloadUrls(REMOTE_NODE_VERSION, file, mirror)
    options.log(
      t('runtime.log.downloadNode', {
        version: REMOTE_NODE_VERSION,
        os: probe.os,
        arch: probe.arch,
        network: netLabel,
        source: mirror === '' ? t('runtime.source.default') : mirror,
      }),
    )
    const archive = posix.join(paths.runtimeDir, `.node-download.${ext}`)
    if (options.localDownload === true) {
      const tmpDir = mkdtempSync(join(tmpdir(), 'drw-node-'))
      const localArchive = join(tmpDir, file)
      try {
        let lastError: unknown
        let downloaded = false
        for (const url of urls) {
          throwIfAborted()
          try {
            await downloadArchiveLocally(url, localArchive, 420000, signal)
            downloaded = true
            break
          } catch (error) {
            lastError = error
          }
        }
        throwIfAborted()
        if (!downloaded) {
          throw new Error(
            t('runtime.error.downloadNodeFailed', {
              message: lastError instanceof Error ? lastError.message : String(lastError),
            }),
          )
        }
        await transport.runChecked(`mkdir -p ${shq(paths.runtimeDir)}`, { timeoutMs: 30000 })
        const sftp = await transport.sftp()
        await sftp.putFile(localArchive, archive, 0o600)
      } finally {
        rmSync(tmpDir, { recursive: true, force: true })
      }
      const script = [
        `mkdir -p ${shq(paths.runtimeDir)}`,
        `cd ${shq(paths.runtimeDir)}`,
        `tar -xf ${shq(archive)} -C ${shq(paths.runtimeDir)}`,
        `rm -f ${shq(archive)}`,
        `test -x ${shq(nodePath)} && ${shq(nodePath)} -v`,
      ].join(' && ')
      await transport.runChecked(script, { timeoutMs: 600000 })
      options.log(t('runtime.log.nodeInstalled', { version: REMOTE_NODE_VERSION, dir: nodeDir }))
    } else {
      const attempts = urls.map(
        (url) => `${proxyPrefix}curl -fL --connect-timeout 15 --max-time 420 -o ${shq(archive)} ${shq(url)}`,
      )
      let downloadCmd = attempts[attempts.length - 1]!
      for (let i = attempts.length - 2; i >= 0; i -= 1) {
        downloadCmd = `if ! ${attempts[i]}; then ${downloadCmd}; fi`
      }
      const script = [
        `mkdir -p ${shq(paths.runtimeDir)}`,
        `cd ${shq(paths.runtimeDir)}`,
        downloadCmd,
        `tar -xf ${shq(archive)} -C ${shq(paths.runtimeDir)}`,
        `rm -f ${shq(archive)}`,
        `test -x ${shq(nodePath)} && ${shq(nodePath)} -v`,
      ].join(' && ')
      await transport.runChecked(script, { timeoutMs: 600000 })
      options.log(t('runtime.log.nodeInstalled', { version: REMOTE_NODE_VERSION, dir: nodeDir }))
    }
  } else if (options.logReuse !== false) {
    options.log(t('runtime.log.reuseManagedNode', { dir: nodeDir }))
  }
  return {
    nodePath,
    nodeBinDir,
    npmCommand: `${shq(nodePath)} ${shq(posix.join(nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'))}`,
    nodeSource: 'managed',
  }
}

export async function ensureRuntime(
  transport: RemoteTransport,
  paths: RemotePaths,
  probe: RemoteProbe,
  options: {
    pnpmVersion: string
    log: (line: string) => void
    proxyUrl?: string
    npmRegistry?: string
    nodeMirror?: string
    signal?: AbortSignal
    t: Translator
  },
): Promise<RemoteRuntime> {
  const { t } = options
  const throwIfAborted = (): void => {
    if (options.signal?.aborted === true) throw new Error(t('connect.error.aborted'))
  }
  const proxyUrl = options.proxyUrl
  const netLabel = proxyUrl === undefined ? t('network.direct') : t('runtime.net.viaTunnel')
  const registry = options.npmRegistry?.trim() ?? ''
  const registryEnv = registry === '' ? '' : `npm_config_registry=${shq(registry)} `
  const registryArgs = registry === '' ? '' : `--registry=${shq(registry)} `
  const proxyPrefix =
    proxyUrl === undefined
      ? ''
      : 'env ' +
        [
          `http_proxy=${shq(proxyUrl)}`,
          `https_proxy=${shq(proxyUrl)}`,
          `HTTP_PROXY=${shq(proxyUrl)}`,
          `HTTPS_PROXY=${shq(proxyUrl)}`,
          `ALL_PROXY=${shq(proxyUrl)}`,
          `all_proxy=${shq(proxyUrl)}`,
          `NO_PROXY=${shq('127.0.0.1,localhost,::1')}`,
          `no_proxy=${shq('127.0.0.1,localhost,::1')}`,
          `npm_config_proxy=${shq(proxyUrl)}`,
          `npm_config_https_proxy=${shq(proxyUrl)}`,
        ].join(' ') +
        ' '
  const node = await ensureNode(transport, paths, probe, {
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(options.npmRegistry === undefined ? {} : { npmRegistry: options.npmRegistry }),
    ...(options.nodeMirror === undefined ? {} : { nodeMirror: options.nodeMirror }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(transport.kind === 'wsl' && !probe.hasCurl ? { localDownload: true } : {}),
    log: options.log,
    t,
  })
  throwIfAborted()
  const { nodePath, nodeBinDir, npmCommand } = node

  const appDir = posix.join(paths.runtimeDir, `dsh-${paths.dshVersion}`)
  const dshBin = posix.join(appDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const pnpmCjs = posix.join(appDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
  const runtimeBinDir = posix.join(appDir, 'bin')
  const pnpmWrapper = posix.join(runtimeBinDir, 'pnpm')

  const checkApp = await transport.runCommand(
    `test -f ${shq(dshBin)} && test -f ${shq(pnpmCjs)} && echo OK || echo MISSING`,
    { timeoutMs: 30000 },
  )
  if (!checkApp.stdout.includes('OK')) {
    throwIfAborted()
    options.log(
      t('runtime.log.installDsh', {
        version: paths.dshVersion,
        pnpm: options.pnpmVersion,
        network: netLabel,
        registry: registry === '' ? '' : t('runtime.log.installDshRegistry', { registry }),
      }),
    )
    const npmProxyArgs =
      proxyUrl === undefined ? '' : `--proxy=${shq(proxyUrl)} --https-proxy=${shq(proxyUrl)} `
    const script = [
      `mkdir -p ${shq(appDir)}`,
      `cd ${shq(appDir)}`,
      `export PATH=${shq(nodeBinDir)}:/usr/local/bin:/usr/bin:/bin:"$PATH"`,
      `${proxyPrefix}${registryEnv}${npmCommand} install ${registryArgs}${npmProxyArgs}--prefix ${shq(appDir)} --no-audit --no-fund --no-package-lock --loglevel=error ` +
        `@deepseek-ai/dsh@${shq(paths.dshVersion)} pnpm@${shq(options.pnpmVersion)}`,
    ].join(' && ')
    await transport.runChecked(script, { timeoutMs: 1200000, maxBytes: 4 * 1024 * 1024 })
    const verify = await transport.runCommand(
      `test -f ${shq(dshBin)} && test -f ${shq(pnpmCjs)} && echo OK || echo MISSING`,
      { timeoutMs: 30000 },
    )
    if (!verify.stdout.includes('OK')) throw new Error(t('runtime.error.missingEntry'))
    options.log(t('runtime.log.installDone', { network: netLabel }))
  } else {
    options.log(t('runtime.log.reuseDsh', { version: paths.dshVersion }))
  }

  const wrapperScript = [
    `mkdir -p ${shq(runtimeBinDir)}`,
    `cat > ${shq(pnpmWrapper)} <<'DRW_PNPM_EOF'`,
    '#!/bin/sh',
    `exec ${shq(nodePath)} ${shq(pnpmCjs)} "$@"`,
    'DRW_PNPM_EOF',
    `chmod +x ${shq(pnpmWrapper)}`,
  ].join('\n')
  await transport.runChecked(wrapperScript, { timeoutMs: 30000 })

  return {
    version: paths.dshVersion,
    nodePath,
    nodeBinDir,
    npmCommand,
    appDir,
    dshBin,
    pnpmWrapper,
    runtimeBinDir,
    nodeSource: node.nodeSource,
  }
}

export async function ensureProfile(
  transport: RemoteTransport,
  paths: RemotePaths,
  rt: RemoteRuntime,
  log: (line: string) => void,
  t: Translator,
): Promise<void> {
  const manifest = posix.join(paths.profileDir, 'package.json')
  const check = await transport.runCommand(`test -f ${shq(manifest)} && echo YES || echo NO`, { timeoutMs: 30000 })
  if (check.stdout.includes('YES')) return
  log(t('profile.log.init'))
  const initLog = posix.join(paths.logsDir, 'profile-init.log')
  const script = [
    `mkdir -p ${shq(paths.homeDir)} ${shq(paths.agentsDir)} ${shq(paths.logsDir)}`,
    `cd ${shq(paths.homeDir)}`,
    pathExport(rt) +
      `env DSH_HOME=${shq(paths.homeDir)} DSH_AGENTS_HOME=${shq(paths.agentsDir)} ` +
      `${shq(rt.nodePath)} ${shq(rt.dshBin)} --profile ${shq(paths.profileName)} --from-default-profile web --dump-config ` +
      `> ${shq(initLog)} 2>&1`,
  ].join(' && ')
  try {
    await transport.runChecked(script, { timeoutMs: 300000 })
  } catch (error) {
    const tail = await transport.runCommand(`tail -n 20 ${shq(initLog)} 2>/dev/null || true`, { timeoutMs: 15000 })
    throw new Error(
      t('profile.error.initFailed', {
        detail: tail.stdout.trim().slice(-800) || (error as Error).message,
      }),
    )
  }
  const verify = await transport.runCommand(`test -f ${shq(manifest)} && echo YES || echo NO`, { timeoutMs: 30000 })
  if (!verify.stdout.includes('YES')) throw new Error(t('profile.error.missingManifest'))
  log(t('profile.log.done', { name: paths.profileName }))
}

export interface RunInfo {
  pid: number
  version: string
  remotePort: number
  localPort: number
  launchUrl: string
  token: string
  startedAt: string
  /** Remote reverse-proxy port injected via HTTP(S)_PROXY when plugin installs go through the SSH tunnel. */
  proxyPort?: number
  /** npm registry mirror injected via npm_config_registry for runtime and plugin installs. */
  npmRegistry?: string
  /** Custom environment variables injected into the remote runtime launch. */
  envVars?: Record<string, string>
  /** Credential mode the runtime was started with. */
  credentialMode?: string
  /** Remote reverse port of the local credential proxy (local-proxy mode). */
  credentialProxyPort?: number
  /** Placeholder credential injected into the remote runtime in local-proxy mode. */
  credentialPlaceholderToken?: string
  /** Unique pidfile used by the detached WSL launcher (removed once the PID was read). */
  pidFile?: string
  /** Non-loopback remote listener target when DSH Web remote connection is enabled. */
  remoteConnection?: RemoteConnectionTarget
}

export async function readRunInfo(transport: RemoteTransport, paths: RemotePaths): Promise<RunInfo | undefined> {
  try {
    const sftp = await transport.sftp()
    const raw = await sftp.readFile(paths.runFile)
    const parsed = JSON.parse(raw.toString('utf8')) as Partial<RunInfo>
    if (typeof parsed.pid !== 'number' || typeof parsed.remotePort !== 'number' || typeof parsed.launchUrl !== 'string') {
      return undefined
    }
    let token = typeof parsed.token === 'string' ? parsed.token : ''
    if (token === '') {
      try {
        token = new URL(parsed.launchUrl).searchParams.get('token') ?? ''
      } catch {
        token = ''
      }
    }
    let envVars: Record<string, string> | undefined
    if (parsed.envVars !== null && typeof parsed.envVars === 'object' && !Array.isArray(parsed.envVars)) {
      const entries = Object.entries(parsed.envVars as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      )
      if (entries.length > 0) envVars = Object.fromEntries(entries)
    }
    let remoteConnection: RemoteConnectionTarget | undefined
    if (
      parsed.remoteConnection !== null &&
      typeof parsed.remoteConnection === 'object' &&
      !Array.isArray(parsed.remoteConnection)
    ) {
      const candidate = parsed.remoteConnection as unknown as Record<string, unknown>
      const bindHost = typeof candidate.bindHost === 'string' ? stripHostBrackets(candidate.bindHost) : ''
      const port = candidate.port
      const publicHost = typeof candidate.publicHost === 'string' ? stripHostBrackets(candidate.publicHost) : ''
      if (bindHost !== '' && typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535) {
        remoteConnection = {
          bindHost,
          port,
          ...(publicHost === '' || publicHost === bindHost ? {} : { publicHost }),
        }
      }
    }
    return {
      pid: parsed.pid,
      version: typeof parsed.version === 'string' ? parsed.version : '',
      remotePort: parsed.remotePort,
      localPort: typeof parsed.localPort === 'number' ? parsed.localPort : 0,
      launchUrl: parsed.launchUrl,
      token,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      ...(typeof parsed.proxyPort === 'number' && parsed.proxyPort > 0 ? { proxyPort: parsed.proxyPort } : {}),
      ...(typeof parsed.npmRegistry === 'string' && parsed.npmRegistry !== '' ? { npmRegistry: parsed.npmRegistry } : {}),
      ...(envVars === undefined ? {} : { envVars }),
      ...(typeof parsed.credentialMode === 'string' && parsed.credentialMode !== ''
        ? { credentialMode: parsed.credentialMode }
        : {}),
      ...(typeof parsed.credentialProxyPort === 'number' && parsed.credentialProxyPort > 0
        ? { credentialProxyPort: parsed.credentialProxyPort }
        : {}),
      ...(typeof parsed.credentialPlaceholderToken === 'string' && parsed.credentialPlaceholderToken !== ''
        ? { credentialPlaceholderToken: parsed.credentialPlaceholderToken }
        : {}),
      ...(typeof parsed.pidFile === 'string' && parsed.pidFile !== '' ? { pidFile: parsed.pidFile } : {}),
      ...(remoteConnection === undefined ? {} : { remoteConnection }),
    }
  } catch {
    return undefined
  }
}

export async function isPidAlive(transport: RemoteTransport, pid: number): Promise<boolean> {
  try {
    const result = await transport.runCommand(`kill -0 ${pid} 2>/dev/null && echo YES || echo NO`, { timeoutMs: 15000 })
    return result.stdout.includes('YES')
  } catch {
    return false
  }
}

function tailLines(text: string, lines: number, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  const tail = trimmed.split(/\r?\n/).slice(-lines).join('\n')
  return tail.length > maxChars ? tail.slice(-maxChars) : tail
}

export interface LaunchOutput {
  pid: number
  launcher?: string
}

export function parseLaunchOutput(stdout: string): LaunchOutput {
  const pidMatch = /PID=(\d+)/.exec(stdout)
  const launcherMatch = /LAUNCH=([A-Za-z0-9._-]+)/.exec(stdout)
  return {
    pid: pidMatch === null ? 0 : Number(pidMatch[1]),
    ...(launcherMatch === null ? {} : { launcher: launcherMatch[1] }),
  }
}

export interface StartScriptSpec {
  paths: RemotePaths
  rt: RemoteRuntime
  localPort: number
  extraEnv: Record<string, string>
  remoteConnection?: RemoteConnectionTarget
}

export interface WslStartScriptSpec extends StartScriptSpec {
  pidFile: string
}

function dshStartCommand(spec: StartScriptSpec): string {
  const { paths, rt, localPort } = spec
  const extra = Object.entries(spec.extraEnv)
    .map(([key, value]) => `${key}=${shq(value)}`)
    .join(' ')
  const host = stripHostBrackets(spec.remoteConnection?.bindHost ?? '127.0.0.1')
  const port = spec.remoteConnection?.port ?? 0
  const trustedHosts = [`127.0.0.1:${localPort}`]
  if (spec.remoteConnection?.publicHost !== undefined) {
    trustedHosts.push(formatAuthority(spec.remoteConnection.publicHost, port))
  }
  const remoteArgs =
    `--host ${host} --port ${port} --no-open` +
    (spec.remoteConnection?.publicHost === undefined
      ? ''
      : ` --public-url ${shq(`http://${formatAuthority(spec.remoteConnection.publicHost, port)}`)}`) +
    ` --trusted-host ${trustedHosts.join(' ')}`
  return (
    `env DSH_HOME=${shq(paths.homeDir)} DSH_AGENTS_HOME=${shq(paths.agentsDir)}` +
    (extra === '' ? '' : ` ${extra}`) +
    ` ${shq(rt.nodePath)} ${shq(rt.dshBin)} --profile ${shq(paths.profileName)} ` +
    remoteArgs
  )
}

/** SSH keeps the proven `nohup ... &` launcher: the sshd session does not reap its background children. */
export function buildSshStartScript(spec: StartScriptSpec): string {
  const { paths, rt } = spec
  return [
    `mkdir -p ${shq(paths.homeDir)} ${shq(paths.agentsDir)} ${shq(paths.runDir)} ${shq(paths.logsDir)}`,
    `: > ${shq(paths.logFile)}`,
    `cd ${shq(paths.homeDir)}`,
    pathExport(rt) + `nohup ${dshStartCommand(spec)} >> ${shq(paths.logFile)} 2>&1 < /dev/null &`,
    'echo "PID=$!"',
  ].join('\n')
}

/**
 * WSL reaps background children when the short-lived wsl.exe session that spawned them exits, so the runtime
 * must detach into a new session (setsid -f, else start-stop-daemon) and report its real PID through a unique
 * pidfile written by the detached child itself.
 */
export function buildWslStartScript(spec: WslStartScriptSpec): string {
  const { paths, rt, pidFile } = spec
  const inner = `echo $$ > ${shq(pidFile)}; exec ${dshStartCommand(spec)} >> ${shq(paths.logFile)} 2>&1 < /dev/null`
  const quotedInner = shq(inner)
  return [
    `mkdir -p ${shq(paths.homeDir)} ${shq(paths.agentsDir)} ${shq(paths.runDir)} ${shq(paths.logsDir)}`,
    `: > ${shq(paths.logFile)}`,
    `cd ${shq(paths.homeDir)}`,
    `rm -f ${shq(pidFile)}`,
    pathExport(rt),
    'DRW_LAUNCH=""',
    'DRW_SSD=""',
    'if command -v setsid >/dev/null 2>&1 && setsid -f true >/dev/null 2>&1; then',
    '  DRW_LAUNCH=setsid-f',
    `  setsid -f /bin/sh -c ${quotedInner} </dev/null >/dev/null 2>&1`,
    'else',
    '  if command -v start-stop-daemon >/dev/null 2>&1; then DRW_SSD=$(command -v start-stop-daemon 2>/dev/null || true); fi',
    '  if [ -z "$DRW_SSD" ] && [ -x /usr/sbin/start-stop-daemon ]; then DRW_SSD=/usr/sbin/start-stop-daemon; fi',
    '  if [ -z "$DRW_SSD" ] && [ -x /sbin/start-stop-daemon ]; then DRW_SSD=/sbin/start-stop-daemon; fi',
    '  if [ -n "$DRW_SSD" ]; then',
    '    DRW_LAUNCH=start-stop-daemon',
    `    "$DRW_SSD" --start --background --make-pidfile --pidfile ${shq(pidFile)} --chdir ${shq(paths.homeDir)} --startas /bin/sh -- -c ${quotedInner} </dev/null >/dev/null 2>&1`,
    '  fi',
    'fi',
    'if [ -z "$DRW_LAUNCH" ]; then',
    '  echo "DRW_ERROR=neither setsid -f nor start-stop-daemon is available" >&2',
    '  exit 127',
    'fi',
    'DRW_DELAY=0.1',
    'DRW_TRIES=50',
    'if ! sleep 0.1 2>/dev/null; then DRW_DELAY=1; DRW_TRIES=5; fi',
    'i=0',
    'while [ $i -lt $DRW_TRIES ]; do',
    `  if [ -s ${shq(pidFile)} ]; then break; fi`,
    '  sleep "$DRW_DELAY" 2>/dev/null || true',
    '  i=$((i+1))',
    'done',
    'DRW_PID=""',
    `if [ -s ${shq(pidFile)} ]; then DRW_PID=$(tr -dc '0-9' < ${shq(pidFile)} 2>/dev/null || true); fi`,
    'if [ -z "$DRW_PID" ]; then echo "DRW_ERROR=no pidfile written by $DRW_LAUNCH" >&2; fi',
    'echo "LAUNCH=$DRW_LAUNCH"',
    'echo "PID=$DRW_PID"',
  ].join('\n')
}

async function cleanupStartFailure(
  transport: RemoteTransport,
  paths: RemotePaths,
  pid: number,
  pidFile: string | undefined,
): Promise<void> {
  const commands: string[] = []
  if (pid > 0) {
    commands.push(
      `kill -TERM ${pid} 2>/dev/null || true`,
      `i=0; while kill -0 ${pid} 2>/dev/null && [ $i -lt 10 ]; do sleep 0.2; i=$((i+1)); done`,
      `kill -KILL ${pid} 2>/dev/null || true`,
    )
  }
  commands.push(`rm -f ${shq(paths.runFile)}`)
  if (pidFile !== undefined) commands.push(`rm -f ${shq(pidFile)}`)
  commands.push('true')
  try {
    await transport.runCommand(commands.join('\n'), { timeoutMs: 15000 })
  } catch {
    // Best-effort cleanup; the original startup error is more important.
  }
}

export async function startRuntime(
  transport: RemoteTransport,
  paths: RemotePaths,
  rt: RemoteRuntime,
  localPort: number,
  options: {
    extraEnv?: Record<string, string>
    log: (line: string) => void
    startupTimeoutMs?: number
    /** Readiness poll interval; overridable for tests. */
    pollIntervalMs?: number
    proxyPort?: number
    npmRegistry?: string
    envVars?: Record<string, string>
    credentialMode?: CredentialMode
    /** Non-loopback DSH Web listener target when remote connection is enabled. */
    remoteConnection?: RemoteConnectionTarget
    credentialProxyPort?: number
    credentialPlaceholderToken?: string
    /** Aborting the wait stops polling and kills the launched runtime process. */
    signal?: AbortSignal
    t: Translator
  },
): Promise<RunInfo> {
  const { t } = options
  const signal = options.signal
  const throwIfAborted = (): void => {
    if (signal?.aborted === true) throw new Error(t('connect.error.aborted'))
  }
  throwIfAborted()
  const extraEnv = options.extraEnv ?? {}
  const pollIntervalMs = options.pollIntervalMs ?? 1200
  const pidFile =
    transport.kind === 'wsl' ? posix.join(paths.runDir, `runtime-${randomUUID()}.pid`) : undefined
  const remoteTarget = options.remoteConnection === undefined ? {} : { remoteConnection: options.remoteConnection }
  const script =
    pidFile === undefined
      ? buildSshStartScript({ paths, rt, localPort, extraEnv, ...remoteTarget })
      : buildWslStartScript({ paths, rt, localPort, extraEnv, pidFile, ...remoteTarget })
  const started = await transport.runCommand(script, { timeoutMs: 30000 })
  const launched = parseLaunchOutput(started.stdout)
  const pid = launched.pid
  if (pid === 0) {
    const detail = tailLines(`${started.stderr}\n${started.stdout}`, 8, 400) || t('common.unknown')
    await cleanupStartFailure(transport, paths, 0, pidFile)
    throw new Error(t('runtime.error.startFailed', { detail }))
  }
  options.log(t('runtime.log.processStarted', { pid }))
  if (pidFile !== undefined) {
    await transport.runCommand(`rm -f ${shq(pidFile)}`, { timeoutMs: 15000 }).catch(() => undefined)
  }
  throwIfAborted()

  const timeoutMs = options.startupTimeoutMs ?? 180000
  const deadline = Date.now() + timeoutMs
  let url: string | undefined
  let lastLog = ''
  try {
    const sftp = await transport.sftp()
    while (Date.now() < deadline) {
      throwIfAborted()
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
      throwIfAborted()
      let logText = ''
      try {
        logText = (await sftp.readFile(paths.logFile)).toString('utf8')
      } catch {
        // log file not ready yet
      }
      if (logText !== '') lastLog = logText
      const match = /dsh web:\s*(https?:\/\/\S+)/.exec(logText)
      if (match !== null) {
        url = match[1]
        break
      }
      const alive = await isPidAlive(transport, pid)
      if (!alive) {
        const detail =
          tailLines(logText, 8, 800) ||
          tailLines(started.stderr, 8, 800) ||
          t('runtime.error.noLogOutput')
        throw new Error(t('runtime.error.exitedAfterStart', { detail }))
      }
    }
    if (url === undefined) {
      let tailText = ''
      try {
        const tail = await transport.runCommand(`tail -n 12 ${shq(paths.logFile)} 2>/dev/null || true`, { timeoutMs: 15000 })
        tailText = tail.stdout
      } catch {
        tailText = ''
      }
      const detail = tailLines(tailText, 12, 800) || tailLines(lastLog, 12, 800) || t('runtime.error.noLogOutput')
      throw new Error(t('runtime.error.startTimeout', { detail }))
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(url)
    } catch {
      throw new Error(t('runtime.error.badUrl', { url }))
    }
    const remotePort = parsedUrl.port === '' ? (parsedUrl.protocol === 'https:' ? 443 : 80) : Number(parsedUrl.port)
    const token = parsedUrl.searchParams.get('token') ?? ''
    if (!Number.isInteger(remotePort) || remotePort <= 0 || token === '') {
      throw new Error(t('runtime.error.urlMissingPortOrToken', { url: url.replace(/token=[^&]+/, 'token=***') }))
    }
    const info: RunInfo = {
      pid,
      version: rt.version,
      remotePort,
      localPort,
      launchUrl: url,
      token,
      startedAt: new Date().toISOString(),
      ...(pidFile === undefined ? {} : { pidFile }),
      ...(options.proxyPort !== undefined && options.proxyPort > 0 ? { proxyPort: options.proxyPort } : {}),
      ...(options.npmRegistry !== undefined && options.npmRegistry !== '' ? { npmRegistry: options.npmRegistry } : {}),
      ...(options.envVars !== undefined && Object.keys(options.envVars).length > 0 ? { envVars: options.envVars } : {}),
      ...(options.credentialMode !== undefined ? { credentialMode: options.credentialMode } : {}),
      ...(options.credentialProxyPort !== undefined && options.credentialProxyPort > 0
        ? { credentialProxyPort: options.credentialProxyPort }
        : {}),
      ...(options.credentialPlaceholderToken !== undefined && options.credentialPlaceholderToken !== ''
        ? { credentialPlaceholderToken: options.credentialPlaceholderToken }
        : {}),
      ...(options.remoteConnection === undefined ? {} : { remoteConnection: options.remoteConnection }),
    }
    const serialized = JSON.stringify(info)
    await sftp.writeFile(paths.runFile, `${serialized}\n`, 0o600)
    options.log(t('runtime.log.ready', { port: remotePort }))
    return info
  } catch (error) {
    await cleanupStartFailure(transport, paths, pid, pidFile)
    throw error
  }
}

export async function stopRuntime(transport: RemoteTransport, paths: RemotePaths): Promise<boolean> {
  const run = await readRunInfo(transport, paths)
  if (run === undefined) return false
  const script = [
    `kill -TERM ${run.pid} 2>/dev/null || true`,
    `i=0; while kill -0 ${run.pid} 2>/dev/null && [ $i -lt 40 ]; do sleep 0.2; i=$((i+1)); done`,
    `kill -KILL ${run.pid} 2>/dev/null || true`,
    `rm -f ${shq(paths.runFile)}`,
    ...(run.pidFile === undefined ? [] : [`rm -f ${shq(run.pidFile)}`]),
    'true',
  ].join('; ')
  await transport.runCommand(script, { timeoutMs: 30000 })
  return true
}
