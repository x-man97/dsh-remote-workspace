import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, posix } from 'node:path'

export function makePaths(root) {
  const at = (...parts) => posix.join(root, ...parts)
  return {
    remoteHome: '/home/x-man',
    root,
    runtimeDir: at('runtime'),
    homeDir: at('home'),
    agentsDir: at('agents'),
    runDir: at('run'),
    logsDir: at('logs'),
    uploadsDir: at('uploads'),
    backupsDir: at('backups'),
    profileDir: at('home', 'profiles', 'remote'),
    profileName: 'remote',
    runFile: at('run', 'remote.json'),
    logFile: at('logs', 'runtime.log'),
    dshVersion: '0.3.0-rc.3',
  }
}

export function makeRuntime(root) {
  return {
    version: '0.3.0-rc.3',
    nodePath: posix.join(root, 'nodebin', 'node'),
    nodeBinDir: posix.join(root, 'nodebin'),
    npmCommand: 'npm',
    appDir: posix.join(root, 'runtime', 'dsh-0.3.0-rc.3'),
    dshBin: posix.join(root, 'runtime', 'dsh-0.3.0-rc.3', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    pnpmWrapper: posix.join(root, 'runtime', 'dsh-0.3.0-rc.3', 'bin', 'pnpm'),
    runtimeBinDir: posix.join(root, 'runtime', 'dsh-0.3.0-rc.3', 'bin'),
    nodeSource: 'system',
  }
}

export function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Deterministic in-memory transport for scripted unit tests. */
export class FakeTransport {
  constructor(kind) {
    this.kind = kind
    this.closed = false
    this.execCalls = []
    this.files = new Map()
    this.writes = []
    this.execHandler = async () => ({ code: 0, stdout: '', stderr: '', timedOut: false })
  }

  get isClosed() {
    return this.closed
  }

  async runCommand(command, options = {}) {
    this.execCalls.push({ command, options })
    return this.execHandler(command, options)
  }

  async runChecked(command, options = {}) {
    const result = await this.runCommand(command, options)
    if (result.timedOut || result.code !== 0) throw new Error(`exec failed: ${result.stderr || result.stdout}`)
    return result
  }

  async sftp() {
    const self = this
    return {
      async readFile(path) {
        if (!self.files.has(path)) throw new Error(`ENOENT ${path}`)
        return Buffer.from(self.files.get(path))
      },
      async writeFile(path, content, mode = 0o600) {
        self.files.set(path, String(content))
        self.writes.push({ path, content: String(content), mode })
      },
      async stat(path) {
        return self.files.has(path)
          ? { size: self.files.get(path).length, mtime: 0, isDirectory: false, isFile: true }
          : undefined
      },
      async readdir() {
        return []
      },
      async mkdir() {},
      async unlink(path) {
        self.files.delete(path)
      },
      async rename(from, to) {
        if (!self.files.has(from)) throw new Error(`ENOENT ${from}`)
        self.files.set(to, self.files.get(from))
        self.files.delete(from)
      },
      async chmod() {},
      async putFile() {},
      close() {},
    }
  }

  async forwardOut() {
    throw new Error('forwardOut not used in unit tests')
  }

  async forwardIn() {
    return 0
  }

  async unforwardIn() {}

  end() {
    this.closed = true
  }
}

function runShell(command, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-c', command],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && error.killed) {
          resolve({ code: -1, stdout: String(stdout), stderr: String(stderr), timedOut: true })
          return
        }
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr), timedOut: false })
      },
    )
  })
}

/** Runs remote commands in the local POSIX shell against the real filesystem to exercise launcher scripts. */
export class LocalShellTransport {
  constructor(kind = 'wsl') {
    this.kind = kind
    this.closed = false
    this.execCalls = []
  }

  get isClosed() {
    return this.closed
  }

  async runCommand(command, options = {}) {
    this.execCalls.push({ command, options })
    return runShell(command, options.timeoutMs ?? 120000)
  }

  async runChecked(command, options = {}) {
    const result = await this.runCommand(command, options)
    if (result.timedOut || result.code !== 0) throw new Error(`exec failed: ${result.stderr || result.stdout}`)
    return result
  }

  async sftp() {
    return {
      async readFile(path) {
        return readFile(path)
      },
      async writeFile(path, content, mode = 0o600) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, content, { mode })
        await chmod(path, mode)
      },
      async stat(path) {
        try {
          const info = await stat(path)
          return { size: info.size, mtime: info.mtimeMs, isDirectory: info.isDirectory(), isFile: info.isFile() }
        } catch {
          return undefined
        }
      },
      async readdir(path) {
        const entries = await readdir(path, { withFileTypes: true })
        return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory(), size: 0 }))
      },
      async mkdir(path) {
        await mkdir(path, { recursive: true })
      },
      async unlink(path) {
        await rm(path, { force: true })
      },
      async rename() {},
      async chmod(path, mode) {
        await chmod(path, mode)
      },
      async putFile() {},
      close() {},
    }
  }

  async forwardOut() {
    throw new Error('forwardOut not used in shell tests')
  }

  async forwardIn() {
    return 0
  }

  async unforwardIn() {}

  end() {
    this.closed = true
  }
}

async function writeExecutable(path, content) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, { mode: 0o755 })
  await chmod(path, 0o755)
}

/** A stand-in for util-linux `setsid`: supports `-f true` probe and `-f <prog> <args>` detached start. */
export async function writeFakeSetsid(path) {
  await writeExecutable(
    path,
    `#!/bin/sh
if [ "$1" = "-f" ]; then
  shift
  if [ "$1" = "true" ] && [ $# -eq 1 ]; then exit 0; fi
  "$@" </dev/null >/dev/null 2>&1 &
  exit 0
fi
exit 1
`,
  )
}

/** Minimal dpkg-style `start-stop-daemon` supporting the launcher flags used by the plugin. */
export async function writeFakeStartStopDaemon(path) {
  await writeExecutable(
    path,
    `#!/bin/sh
chdir=""
startas=""
while [ $# -gt 0 ]; do
  case "$1" in
    --chdir) chdir="$2"; shift 2 ;;
    --startas) startas="$2"; shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
( cd "$chdir" 2>/dev/null || true; exec "$startas" "$@" ) </dev/null >/dev/null 2>&1 &
exit 0
`,
  )
}

/**
 * Fake node entry: prints optional lines, echoes selected env vars, then either exits or sleeps as the runtime.
 */
export async function writeFakeNode(path, options = {}) {
  const { lines = [], echoEnv = [], exitCode = 0, sleepSeconds = 60 } = options
  const script = ['#!/bin/sh']
  for (const name of echoEnv) script.push(`printf '%s=%s\\n' ${shellQuote(name)} "$${name}"`)
  for (const line of lines) script.push(`printf '%s\\n' ${shellQuote(line)}`)
  if (exitCode !== 0) script.push(`exit ${exitCode}`)
  if (sleepSeconds > 0) script.push(`exec /bin/sleep ${sleepSeconds}`)
  await writeExecutable(path, `${script.join('\n')}\n`)
}

export async function prepareRuntime(root, options = {}) {
  const rt = makeRuntime(root)
  if (options.launcher === 'setsid') {
    await writeFakeSetsid(posix.join(rt.runtimeBinDir, 'setsid'))
  } else if (options.launcher === 'start-stop-daemon') {
    await writeFakeStartStopDaemon(posix.join(rt.runtimeBinDir, 'start-stop-daemon'))
  }
  const port = options.port ?? 41234
  const token = options.token ?? 'tok-abc'
  await writeFakeNode(rt.nodePath, {
    lines:
      options.lines ??
      [`boot ok`, `dsh web: http://127.0.0.1:${port}/?token=${token}`],
    echoEnv: options.echoEnv ?? [],
    exitCode: options.exitCode ?? 0,
    sleepSeconds: options.sleepSeconds ?? 60,
  })
  return rt
}

export async function killPid(pid) {
  if (pid === undefined || pid <= 0) return
  await runShell(`kill -KILL ${pid} 2>/dev/null || true`, 5000)
}

export async function waitUntil(check, timeoutMs = 3000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}
