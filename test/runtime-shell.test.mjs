import test from 'node:test'
import assert from 'node:assert/strict'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'

import { createTranslator } from '../lib/host/i18n.js'
import {
  buildWslStartScript,
  isPidAlive,
  parseLaunchOutput,
  startRuntime,
  stopRuntime,
} from '../lib/host/runtime/manager.js'
import { LocalShellTransport, killPid, makePaths, prepareRuntime, waitUntil } from './helpers.mjs'

const en = createTranslator('en')

function hasExecutable(candidates) {
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch {
      // keep looking
    }
  }
  return false
}

const systemSetsid = hasExecutable(['/usr/bin/setsid', '/bin/setsid', '/usr/local/bin/setsid'])
const systemSsd = hasExecutable([
  '/usr/sbin/start-stop-daemon',
  '/sbin/start-stop-daemon',
  '/usr/bin/start-stop-daemon',
  '/usr/local/bin/start-stop-daemon',
])

async function makeRoot(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

test('WSL (setsid -f): detached runtime survives, writes dsh web, and stops cleanly', async () => {
  const root = await makeRoot("drw wsl 'q' ")
  const transport = new LocalShellTransport('wsl')
  let info
  try {
    const paths = makePaths(root)
    const rt = await prepareRuntime(root, {
      launcher: 'setsid',
      port: 41234,
      token: 'tok-abc',
      echoEnv: ['DRW_TEST_TOKEN'],
    })
    const logs = []
    info = await startRuntime(transport, paths, rt, 56123, {
      extraEnv: { DRW_TEST_TOKEN: "va l'ue $HOME" },
      log: (line) => logs.push(line),
      startupTimeoutMs: 8000,
      pollIntervalMs: 40,
      t: en,
    })
    assert.ok(Number.isInteger(info.pid) && info.pid > 0)
    assert.equal(info.remotePort, 41234)
    assert.equal(info.token, 'tok-abc')
    assert.equal(info.localPort, 56123)
    assert.equal(info.version, '0.3.0-rc.3')
    assert.ok(info.pidFile?.startsWith(`${paths.runDir}/`))
    const logText = await readFile(paths.logFile, 'utf8')
    assert.match(logText, /dsh web: http:\/\/127\.0\.0\.1:41234\/\?token=tok-abc/)
    assert.ok(logText.includes("DRW_TEST_TOKEN=va l'ue $HOME"), `env value quoting broke: ${logText}`)
    const run = JSON.parse(await readFile(paths.runFile, 'utf8'))
    assert.equal(run.pid, info.pid)
    assert.equal(run.pidFile, info.pidFile)
    const runStat = await stat(paths.runFile)
    assert.equal(runStat.mode & 0o777, 0o600)
    assert.deepEqual(await readdir(paths.runDir), ['remote.json'])
    assert.equal(await isPidAlive(transport, info.pid), true)
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(await isPidAlive(transport, info.pid), true, 'detached process should stay alive')
    assert.ok(logs.some((line) => line.includes(`pid=${info.pid}`)))

    assert.equal(await stopRuntime(transport, paths), true)
    assert.equal(await waitUntil(async () => !(await isPidAlive(transport, info.pid))), true)
    assert.deepEqual(await readdir(paths.runDir), [])
    await assert.rejects(stat(info.pidFile))
    info = undefined
  } finally {
    if (info) await killPid(info.pid)
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'WSL launcher falls back to start-stop-daemon when setsid -f is unavailable',
  { skip: systemSetsid ? 'local system provides setsid, cannot exercise the fallback branch' : false },
  async () => {
    const root = await makeRoot('drw wsl ssd ')
    const transport = new LocalShellTransport('wsl')
    let pid = 0
    try {
      const paths = makePaths(root)
      const rt = await prepareRuntime(root, { launcher: 'start-stop-daemon' })
      const pidFile = posix.join(paths.runDir, 'runtime-abc.pid')
      const script = buildWslStartScript({ paths, rt, localPort: 56124, extraEnv: {}, pidFile })
      const result = await transport.runCommand(script, { timeoutMs: 20000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseLaunchOutput(result.stdout)
      assert.equal(parsed.launcher, 'start-stop-daemon')
      assert.ok(parsed.pid > 0)
      pid = parsed.pid
      assert.equal(await waitUntil(() => isPidAlive(transport, pid), 1500), true)
      const logReady = await waitUntil(
        async () => (await readFile(paths.logFile, 'utf8')).includes('dsh web:'),
        2000,
      )
      assert.equal(logReady, true)
      const logText = await readFile(paths.logFile, 'utf8')
      assert.match(logText, /dsh web: http:\/\/127\.0\.0\.1:41234\/\?token=tok-abc/)
      assert.ok(await stat(pidFile))
      await killPid(pid)
      pid = 0
    } finally {
      await killPid(pid)
      await rm(root, { recursive: true, force: true })
    }
  },
)

test(
  'WSL launcher reports a clear error when neither detached launcher is available',
  { skip: systemSetsid || systemSsd ? 'local system provides a launcher, cannot exercise the missing branch' : false },
  async () => {
    const root = await makeRoot('drw wsl none ')
    const transport = new LocalShellTransport('wsl')
    try {
      const paths = makePaths(root)
      const rt = await prepareRuntime(root, { launcher: 'none' })
      const script = buildWslStartScript({
        paths,
        rt,
        localPort: 56125,
        extraEnv: {},
        pidFile: posix.join(paths.runDir, 'runtime-x.pid'),
      })
      const result = await transport.runCommand(script, { timeoutMs: 20000 })
      assert.equal(result.code, 127)
      assert.match(result.stderr, /DRW_ERROR=neither setsid -f nor start-stop-daemon is available/)
      assert.equal(parseLaunchOutput(result.stdout).pid, 0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('WSL start reports the last log lines quickly when the process exits during startup', async () => {
  const root = await makeRoot('drw wsl exit ')
  const transport = new LocalShellTransport('wsl')
  try {
    const paths = makePaths(root)
    const rt = await prepareRuntime(root, {
      launcher: 'setsid',
      lines: ['Error: invalid runtime arguments', 'second failure line'],
      exitCode: 1,
      sleepSeconds: 0,
    })
    const startedAt = Date.now()
    await assert.rejects(
      startRuntime(transport, paths, rt, 56126, {
        log: () => {},
        startupTimeoutMs: 8000,
        pollIntervalMs: 40,
        t: en,
      }),
      (error) => {
        assert.match(error.message, /Remote DSH exited after start/)
        assert.match(error.message, /Error: invalid runtime arguments/)
        assert.match(error.message, /second failure line/)
        return true
      },
    )
    assert.ok(Date.now() - startedAt < 4000, 'exitedAfterStart should be reported promptly')
    assert.deepEqual(await readdir(paths.runDir), [])
    await assert.rejects(stat(paths.runFile))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('WSL consecutive start/stop cycles replace the process and pidfile without duplicates', async () => {
  const root = await makeRoot('drw wsl restart ')
  const transport = new LocalShellTransport('wsl')
  const pids = []
  try {
    const paths = makePaths(root)
    const rt = await prepareRuntime(root, { launcher: 'setsid', port: 41235, token: 'tok-r' })
    const first = await startRuntime(transport, paths, rt, 56127, {
      log: () => {},
      startupTimeoutMs: 8000,
      pollIntervalMs: 40,
      t: en,
    })
    pids.push(first.pid)
    assert.equal(await isPidAlive(transport, first.pid), true)
    assert.equal(await stopRuntime(transport, paths), true)
    assert.equal(await waitUntil(async () => !(await isPidAlive(transport, first.pid))), true)
    assert.deepEqual(await readdir(paths.runDir), [])

    const second = await startRuntime(transport, paths, rt, 56127, {
      log: () => {},
      startupTimeoutMs: 8000,
      pollIntervalMs: 40,
      t: en,
    })
    pids.push(second.pid)
    assert.notEqual(second.pid, first.pid)
    assert.notEqual(second.pidFile, first.pidFile)
    assert.equal(await isPidAlive(transport, first.pid), false)
    assert.equal(await isPidAlive(transport, second.pid), true)
    assert.deepEqual(await readdir(paths.runDir), ['remote.json'])
    const proc = await transport.runCommand(`ps -o pid= -p ${first.pid} 2>/dev/null || true`, { timeoutMs: 5000 })
    assert.equal(proc.stdout.trim(), '', 'the old runtime process should be gone')
    assert.equal(await stopRuntime(transport, paths), true)
    assert.equal(await waitUntil(async () => !(await isPidAlive(transport, second.pid))), true)
    assert.deepEqual(await readdir(paths.runDir), [])
    pids.length = 0
  } finally {
    for (const pid of pids) await killPid(pid)
    await rm(root, { recursive: true, force: true })
  }
})

test('stopRuntime cleans run/remote.json and pidfile when the runtime already exited', async () => {
  const root = await makeRoot('drw wsl dead ')
  const transport = new LocalShellTransport('wsl')
  let pid = 0
  try {
    const paths = makePaths(root)
    const rt = await prepareRuntime(root, { launcher: 'setsid' })
    const info = await startRuntime(transport, paths, rt, 56129, {
      log: () => {},
      startupTimeoutMs: 8000,
      pollIntervalMs: 40,
      t: en,
    })
    pid = info.pid
    await killPid(pid)
    assert.equal(await waitUntil(async () => !(await isPidAlive(transport, pid))), true)
    assert.equal(await stopRuntime(transport, paths), true)
    assert.deepEqual(await readdir(paths.runDir), [])
    await assert.rejects(stat(paths.runFile))
    await assert.rejects(stat(info.pidFile))
    pid = 0
  } finally {
    await killPid(pid)
    await rm(root, { recursive: true, force: true })
  }
})

test('SSH launch path still starts via nohup, logs dsh web, and stops cleanly', async () => {
  const root = await makeRoot('drw ssh ')
  const transport = new LocalShellTransport('ssh')
  let info
  try {
    const paths = makePaths(root)
    const rt = await prepareRuntime(root, { port: 41236, token: 'tok-ssh' })
    info = await startRuntime(transport, paths, rt, 56128, {
      log: () => {},
      startupTimeoutMs: 8000,
      pollIntervalMs: 40,
      t: en,
    })
    assert.equal(info.pidFile, undefined)
    assert.equal(info.remotePort, 41236)
    assert.equal(info.token, 'tok-ssh')
    assert.equal(await isPidAlive(transport, info.pid), true)
    const logText = await readFile(paths.logFile, 'utf8')
    assert.match(logText, /dsh web: http:\/\/127\.0\.0\.1:41236\/\?token=tok-ssh/)
    assert.deepEqual(await readdir(paths.runDir), ['remote.json'])
    assert.equal(await stopRuntime(transport, paths), true)
    assert.equal(await waitUntil(async () => !(await isPidAlive(transport, info.pid))), true)
    assert.deepEqual(await readdir(paths.runDir), [])
    info = undefined
  } finally {
    if (info) await killPid(info.pid)
    await rm(root, { recursive: true, force: true })
  }
})
