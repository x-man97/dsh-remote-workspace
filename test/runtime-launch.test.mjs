import test from 'node:test'
import assert from 'node:assert/strict'

import { createTranslator } from '../lib/host/i18n.js'
import {
  buildSshStartScript,
  buildWslStartScript,
  ensureNode,
  nodeDownloadUrls,
  parseLaunchOutput,
  readRunInfo,
  startRuntime,
  stopRuntime,
} from '../lib/host/runtime/manager.js'
import { FakeTransport, makePaths, makeRuntime } from './helpers.mjs'

const en = createTranslator('en')

function collectLogs() {
  const lines = []
  return { lines, log: (line) => lines.push(line) }
}

test('buildSshStartScript keeps the proven nohup launcher', () => {
  const paths = makePaths('/remote/root')
  const rt = makeRuntime('/remote/root')
  const script = buildSshStartScript({
    paths,
    rt,
    localPort: 50123,
    extraEnv: { DRW_EXTRA: "va l'ue" },
  })
  assert.match(script, /^mkdir -p /)
  assert.match(script, /: > '\/remote\/root\/logs\/runtime\.log'/)
  assert.match(script, /cd '\/remote\/root\/home'/)
  assert.match(script, /nohup env DSH_HOME='\/remote\/root\/home' DSH_AGENTS_HOME='\/remote\/root\/agents' DRW_EXTRA='va l'\\''ue'/)
  assert.match(script, /--profile 'remote' --host 127\.0\.0\.1 --port 0 --no-open --trusted-host 127\.0\.0\.1:50123 >> '\/remote\/root\/logs\/runtime\.log' 2>&1 < \/dev\/null &/)
  assert.match(script, /echo "PID=\$!"/)
  assert.doesNotMatch(script, /setsid|start-stop-daemon|LAUNCH=|runtime-[0-9a-f-]+\.pid/)
})

test('buildWslStartScript detaches via setsid -f with start-stop-daemon fallback and unique pidfile', () => {
  const paths = makePaths("/remote/ro ot 'x'")
  const rt = makeRuntime("/remote/ro ot 'x'")
  const pidFile = "/remote/ro ot 'x'/run/runtime-11111111-2222-4333-8444-555555555555.pid"
  const script = buildWslStartScript({
    paths,
    rt,
    localPort: 50124,
    extraEnv: { DRW_EXTRA: "va l'ue $HOME" },
    pidFile,
  })
  assert.match(script, /: > '\/remote\/ro ot '\\''x'\\''\/logs\/runtime\.log'/)
  assert.match(script, /rm -f '\/remote\/ro ot '\\''x'\\''\/run\/runtime-11111111-2222-4333-8444-555555555555\.pid'/)
  assert.match(script, /export PATH='\/remote\/ro ot '\\''x'\\''\/runtime\/dsh-0\.3\.0-rc\.3\/bin':'\/remote\/ro ot '\\''x'\\''\/nodebin':\/usr\/local\/bin:\/usr\/bin:\/bin:"\$PATH";/)
  assert.match(script, /command -v setsid >\/dev\/null 2>&1 && setsid -f true >\/dev\/null 2>&1/)
  assert.match(script, /DRW_LAUNCH=setsid-f/)
  assert.match(script, /setsid -f \/bin\/sh -c '/)
  assert.match(script, /echo \$\$ > /)
  assert.match(script, /exec env DSH_HOME=/)
  assert.match(script, /--trusted-host 127\.0\.0\.1:50124/)
  assert.match(script, /DSH_AGENTS_HOME=/)
  assert.match(script, /2>&1 < \/dev\/null'/)
  assert.match(script, /--start --background --make-pidfile --pidfile /)
  assert.match(script, /--chdir '\/remote\/ro ot '\\''x'\\''\/home' --startas \/bin\/sh -- -c /)
  assert.match(script, /DRW_ERROR=neither setsid -f nor start-stop-daemon is available/)
  assert.match(script, /echo "LAUNCH=\$DRW_LAUNCH"/)
  assert.match(script, /echo "PID=\$DRW_PID"/)
  assert.doesNotMatch(script, /\bnohup\b/)
})

test('parseLaunchOutput reads launcher method and PID from stdout', () => {
  assert.deepEqual(parseLaunchOutput('LAUNCH=setsid-f\nPID=4242\n'), { pid: 4242, launcher: 'setsid-f' })
  assert.deepEqual(parseLaunchOutput('LAUNCH=start-stop-daemon\r\nPID=88\r\n'), {
    pid: 88,
    launcher: 'start-stop-daemon',
  })
  assert.deepEqual(parseLaunchOutput('PID=77\n'), { pid: 77 })
  assert.deepEqual(parseLaunchOutput('LAUNCH=setsid-f\nPID=\n'), { pid: 0, launcher: 'setsid-f' })
  assert.deepEqual(parseLaunchOutput(''), { pid: 0 })
})

test('startRuntime (SSH) keeps the nohup launch flow and writes run/remote.json', async () => {
  const paths = makePaths('/remote/ssh')
  const rt = makeRuntime('/remote/ssh')
  const transport = new FakeTransport('ssh')
  transport.files.set(paths.logFile, 'dsh web: http://127.0.0.1:43210/?token=tok-ssh\n')
  transport.execHandler = async (command) => {
    if (command.includes('nohup env')) return { code: 0, stdout: 'PID=1234\n', stderr: '', timedOut: false }
    if (/^kill -0 1234/.test(command)) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const { lines, log } = collectLogs()
  const info = await startRuntime(transport, paths, rt, 50555, {
    extraEnv: { DRW_TEST: 'v' },
    log,
    startupTimeoutMs: 1000,
    pollIntervalMs: 5,
    t: en,
  })
  assert.equal(info.pid, 1234)
  assert.equal(info.version, '0.3.0-rc.3')
  assert.equal(info.remotePort, 43210)
  assert.equal(info.localPort, 50555)
  assert.equal(info.launchUrl, 'http://127.0.0.1:43210/?token=tok-ssh')
  assert.equal(info.token, 'tok-ssh')
  assert.equal(typeof info.startedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(info.startedAt)))
  assert.equal(info.pidFile, undefined)
  assert.equal(transport.writes.length, 1)
  assert.equal(transport.writes[0].path, paths.runFile)
  assert.equal(transport.writes[0].mode, 0o600)
  assert.equal(JSON.parse(transport.writes[0].content).pid, 1234)
  assert.match(transport.execCalls[0].command, /nohup env/)
  assert.doesNotMatch(transport.execCalls[0].command, /setsid|start-stop-daemon|LAUNCH=/)
  assert.ok(lines.some((line) => line.includes('pid=1234')))
  assert.ok(lines.some((line) => line.includes('remote port 43210')))
  for (const call of transport.execCalls) {
    assert.doesNotMatch(call.command, /kill -TERM|rm -f .*remote\.json.*\n.*true/)
  }
})

test('startRuntime (WSL) reads the PID from the detached launcher, removes the pidfile and records it', async () => {
  const paths = makePaths('/remote/wsl')
  const rt = makeRuntime('/remote/wsl')
  const transport = new FakeTransport('wsl')
  transport.files.set(paths.logFile, 'booting\ndsh web: http://127.0.0.1:40001/?token=tok-wsl\n')
  let launchScript = ''
  transport.execHandler = async (command) => {
    if (launchScript === '') {
      launchScript = command
      return { code: 0, stdout: 'LAUNCH=setsid-f\nPID=5678\n', stderr: '', timedOut: false }
    }
    if (/^kill -0 5678/.test(command)) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const { lines, log } = collectLogs()
  const info = await startRuntime(transport, paths, rt, 50556, {
    log,
    startupTimeoutMs: 1000,
    pollIntervalMs: 5,
    t: en,
  })
  assert.equal(info.pid, 5678)
  assert.equal(info.remotePort, 40001)
  assert.equal(info.token, 'tok-wsl')
  assert.equal(info.localPort, 50556)
  assert.match(info.pidFile ?? '', /^\/remote\/wsl\/run\/runtime-[0-9a-f-]{36}\.pid$/)
  assert.ok(launchScript.includes(`rm -f '${info.pidFile}'`))
  assert.ok(launchScript.includes('setsid -f /bin/sh -c'))
  assert.ok(!launchScript.includes('nohup'))
  const pidCleanup = transport.execCalls.find((call) => call.command === `rm -f '${info.pidFile}'`)
  assert.ok(pidCleanup, 'pidfile should be removed right after the PID is read')
  const written = JSON.parse(transport.writes[0].content)
  assert.equal(written.pid, 5678)
  assert.equal(written.pidFile, info.pidFile)
  assert.equal(transport.writes[0].mode, 0o600)
  assert.ok(lines.some((line) => line.includes('pid=5678')))
})

test('startRuntime (WSL) uses a fresh unique pidfile for every launch', async () => {
  const paths = makePaths('/remote/wsl')
  const rt = makeRuntime('/remote/wsl')
  const scripts = []
  for (let i = 0; i < 2; i += 1) {
    const transport = new FakeTransport('wsl')
    transport.files.set(paths.logFile, 'dsh web: http://127.0.0.1:40002/?token=t\n')
    let launch = true
    transport.execHandler = async (command) => {
      if (launch) {
        launch = false
        scripts.push(command)
        return { code: 0, stdout: `LAUNCH=setsid-f\nPID=${7000 + i}\n`, stderr: '', timedOut: false }
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    await startRuntime(transport, paths, rt, 50557, { log: () => {}, startupTimeoutMs: 1000, pollIntervalMs: 5, t: en })
  }
  const matchPid = (script) => /rm -f '([^']*\/run\/runtime-[0-9a-f-]{36}\.pid)'/.exec(script)?.[1]
  const first = matchPid(scripts[0])
  const second = matchPid(scripts[1])
  assert.ok(first !== undefined)
  assert.ok(second !== undefined)
  assert.notEqual(first, second)
})

test('startRuntime (WSL) reports exitedAfterStart with the last log lines and cleans up', async () => {
  const paths = makePaths('/remote/wsl')
  const rt = makeRuntime('/remote/wsl')
  const transport = new FakeTransport('wsl')
  transport.files.set(paths.logFile, 'booting runtime\nError: listener failed: EADDRINUSE\n')
  let launch = true
  transport.execHandler = async (command) => {
    if (launch) {
      launch = false
      return { code: 0, stdout: 'LAUNCH=setsid-f\nPID=999\n', stderr: '', timedOut: false }
    }
    if (/^kill -0 999/.test(command)) return { code: 0, stdout: 'NO\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const startedAt = Date.now()
  await assert.rejects(
    startRuntime(transport, paths, rt, 50558, { log: () => {}, startupTimeoutMs: 5000, pollIntervalMs: 5, t: en }),
    (error) => {
      assert.match(error.message, /Remote DSH exited after start/)
      assert.match(error.message, /Error: listener failed: EADDRINUSE/)
      assert.match(error.message, /booting runtime/)
      return true
    },
  )
  assert.ok(Date.now() - startedAt < 1500, 'immediate exit should be reported quickly')
  const cleanup = transport.execCalls.find((call) => call.command.includes('kill -TERM 999'))
  assert.ok(cleanup, 'the dead PID should be cleaned up')
  assert.match(cleanup.command, /rm -f '\/remote\/wsl\/run\/remote\.json'/)
  assert.match(cleanup.command, /rm -f '\/remote\/wsl\/run\/runtime-[0-9a-f-]{36}\.pid'/)
  assert.equal(transport.writes.length, 0)
})

test('startRuntime (WSL) uses a non-empty fallback detail when the log is empty', async () => {
  const paths = makePaths('/remote/wsl')
  const rt = makeRuntime('/remote/wsl')
  const transport = new FakeTransport('wsl')
  let launch = true
  transport.execHandler = async (command) => {
    if (launch) {
      launch = false
      return { code: 0, stdout: 'LAUNCH=setsid-f\nPID=999\n', stderr: '', timedOut: false }
    }
    if (/^kill -0 999/.test(command)) return { code: 0, stdout: 'NO\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  await assert.rejects(
    startRuntime(transport, paths, rt, 50559, { log: () => {}, startupTimeoutMs: 5000, pollIntervalMs: 5, t: en }),
    (error) => {
      assert.match(error.message, /Remote DSH exited after start/)
      assert.match(error.message, /\(no output in runtime\.log\)/)
      assert.doesNotMatch(error.message, /:\s*$/)
      return true
    },
  )
})

test('startRuntime (WSL) times out, kills the detached process and removes run/pid files', async () => {
  const paths = makePaths('/remote/wsl')
  const rt = makeRuntime('/remote/wsl')
  const transport = new FakeTransport('wsl')
  transport.files.set(paths.logFile, 'still starting...\n')
  let launch = true
  transport.execHandler = async (command) => {
    if (launch) {
      launch = false
      return { code: 0, stdout: 'LAUNCH=setsid-f\nPID=888\n', stderr: '', timedOut: false }
    }
    if (/^kill -0 888/.test(command)) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    if (/^tail -n 12/.test(command)) {
      return { code: 0, stdout: 'still starting...\nlast line before timeout\n', stderr: '', timedOut: false }
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  await assert.rejects(
    startRuntime(transport, paths, rt, 50560, { log: () => {}, startupTimeoutMs: 30, pollIntervalMs: 5, t: en }),
    (error) => {
      assert.match(error.message, /Timed out waiting for remote DSH to start/)
      assert.match(error.message, /last line before timeout/)
      return true
    },
  )
  const cleanup = transport.execCalls.find((call) => call.command.includes('kill -TERM 888'))
  assert.ok(cleanup)
  assert.match(cleanup.command, /kill -KILL 888/)
  assert.match(cleanup.command, /rm -f '\/remote\/wsl\/run\/remote\.json'/)
  assert.match(cleanup.command, /rm -f '\/remote\/wsl\/run\/runtime-[0-9a-f-]{36}\.pid'/)
  assert.equal(transport.writes.length, 0)
})

test('startRuntime (WSL) launch failure surfaces launcher stderr and removes the pidfile', async () => {
  const paths = makePaths('/remote/wsl')
  const rt = makeRuntime('/remote/wsl')
  const transport = new FakeTransport('wsl')
  let launch = true
  transport.execHandler = async () => {
    if (launch) {
      launch = false
      return {
        code: 127,
        stdout: '',
        stderr: 'DRW_ERROR=neither setsid -f nor start-stop-daemon is available\n',
        timedOut: false,
      }
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const { lines, log } = collectLogs()
  await assert.rejects(
    startRuntime(transport, paths, rt, 50561, { log, startupTimeoutMs: 1000, pollIntervalMs: 5, t: en }),
    (error) => {
      assert.match(error.message, /Failed to start remote runtime/)
      assert.match(error.message, /DRW_ERROR=neither setsid -f nor start-stop-daemon is available/)
      return true
    },
  )
  const cleanup = transport.execCalls.find((call) => call.command.includes("rm -f '/remote/wsl/run/remote.json'"))
  assert.ok(cleanup)
  assert.match(cleanup.command, /rm -f '\/remote\/wsl\/run\/runtime-[0-9a-f-]{36}\.pid'/)
  assert.equal(lines.length, 0)
  assert.equal(transport.writes.length, 0)
})

test('nodeDownloadUrls keeps built-in sources by default and replaces them with a configured mirror', () => {
  const file = 'node-v24.22.3-linux-x64.tar.xz'
  assert.deepEqual(nodeDownloadUrls('24.22.3', file), [
    `https://nodejs.org/dist/v24.22.3/${file}`,
    `https://npmmirror.com/mirrors/node/v24.22.3/${file}`,
  ])
  assert.deepEqual(nodeDownloadUrls('24.22.3', file, 'https://mirror.example.com/node/'), [
    `https://mirror.example.com/node/v24.22.3/${file}`,
  ])
  assert.deepEqual(nodeDownloadUrls('24.22.3', file, '  '), nodeDownloadUrls('24.22.3', file))
})

test('ensureNode downloads from the configured mirror instead of the built-in sources', async () => {
  const probe = { os: 'Linux', arch: 'x64', hasCurl: true, hasTar: true }
  const file = 'node-v24.22.3-linux-x64.tar.xz'
  const archive = '/remote/root/runtime/.node-download.tar.xz'
  const run = async (nodeMirror) => {
    const transport = new FakeTransport('ssh')
    transport.execHandler = async () => ({ code: 0, stdout: '', stderr: '', timedOut: false })
    const { lines, log } = collectLogs()
    const node = await ensureNode(transport, makePaths('/remote/root'), probe, {
      log,
      t: en,
      ...(nodeMirror === undefined ? {} : { nodeMirror }),
    })
    assert.equal(node.nodeSource, 'managed')
    assert.equal(transport.execCalls.length, 2)
    return { script: transport.execCalls[1].command, lines }
  }

  const url1 = `https://nodejs.org/dist/v24.22.3/${file}`
  const url2 = `https://npmmirror.com/mirrors/node/v24.22.3/${file}`
  const builtin = await run(undefined)
  assert.ok(
    builtin.script.includes(
      `if ! curl -fL --connect-timeout 15 --max-time 420 -o '${archive}' '${url1}'; ` +
        `then curl -fL --connect-timeout 15 --max-time 420 -o '${archive}' '${url2}'; fi`,
    ),
  )
  assert.ok(builtin.lines.some((line) => line.includes('source nodejs.org / npmmirror')))

  const mirrored = await run('https://mirror.example.com/node/')
  assert.ok(mirrored.script.includes(`curl -fL --connect-timeout 15 --max-time 420 -o '${archive}' 'https://mirror.example.com/node/v24.22.3/${file}'`))
  assert.ok(!mirrored.script.includes('nodejs.org'))
  assert.ok(!mirrored.script.includes('npmmirror.com'))
  assert.ok(!mirrored.script.includes('if ! curl'))
  assert.ok(mirrored.lines.some((line) => line.includes('source https://mirror.example.com/node/')))
})

test('startRuntime stops polling, kills the launched process and records nothing when aborted', async () => {
  const paths = makePaths('/remote/abort')
  const rt = makeRuntime('/remote/abort')
  const transport = new FakeTransport('ssh')
  transport.files.set(paths.logFile, 'still starting...\n')
  let launch = true
  transport.execHandler = async (command) => {
    if (launch) {
      launch = false
      return { code: 0, stdout: 'PID=4321\n', stderr: '', timedOut: false }
    }
    if (/^kill -0 4321/.test(command)) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(
    startRuntime(transport, paths, rt, 50570, {
      log: () => {},
      startupTimeoutMs: 5000,
      pollIntervalMs: 10,
      signal: controller.signal,
      t: en,
    }),
    /aborted/i,
  )
  const cleanup = transport.execCalls.find((call) => call.command.includes('kill -TERM 4321'))
  assert.ok(cleanup, 'the launched process should be cleaned up on abort')
  assert.match(cleanup.command, /rm -f '\/remote\/abort\/run\/remote\.json'/)
  assert.equal(transport.writes.length, 0)
})

test('startRuntime passes custom env vars into the launch and records them in run/remote.json', async () => {
  const paths = makePaths('/remote/envvars')
  const rt = makeRuntime('/remote/envvars')
  const transport = new FakeTransport('ssh')
  transport.files.set(paths.logFile, 'dsh web: http://127.0.0.1:43211/?token=tok-env\n')
  transport.execHandler = async (command) => {
    if (command.includes('nohup env')) return { code: 0, stdout: 'PID=2468\n', stderr: '', timedOut: false }
    if (/^kill -0 2468/.test(command)) return { code: 0, stdout: 'YES\n', stderr: '', timedOut: false }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  const envVars = { NODE_OPTIONS: '--report-exclude-network' }
  const run = await startRuntime(transport, paths, rt, 50571, {
    extraEnv: envVars,
    envVars,
    log: () => {},
    startupTimeoutMs: 1000,
    pollIntervalMs: 5,
    t: en,
  })
  assert.equal(run.pid, 2468)
  assert.match(transport.execCalls[0].command, /NODE_OPTIONS='--report-exclude-network'/)
  assert.deepEqual(JSON.parse(transport.writes[0].content).envVars, envVars)
  const info = await readRunInfo(transport, paths)
  assert.equal(info?.pid, 2468)
  assert.deepEqual(info?.envVars, envVars)
})

test('stopRuntime kills the recorded PID and removes run/remote.json and pidfile', async () => {
  const paths = makePaths('/remote/wsl')
  const transport = new FakeTransport('wsl')
  transport.files.set(
    paths.runFile,
    JSON.stringify({
      pid: 777,
      version: '0.3.0-rc.3',
      remotePort: 40000,
      localPort: 50562,
      launchUrl: 'http://127.0.0.1:40000/?token=t',
      token: 't',
      startedAt: '2026-12-17T00:00:00.000Z',
      pidFile: '/remote/wsl/run/runtime-x.pid',
    }),
  )
  const stopped = await stopRuntime(transport, paths)
  assert.equal(stopped, true)
  const script = transport.execCalls[0].command
  assert.match(script, /kill -TERM 777 2>\/dev\/null \|\| true/)
  assert.match(script, /kill -KILL 777 2>\/dev\/null \|\| true/)
  assert.match(script, /rm -f '\/remote\/wsl\/run\/remote\.json'/)
  assert.match(script, /rm -f '\/remote\/wsl\/run\/runtime-x\.pid'/)
})

test('stopRuntime returns false without side effects when run/remote.json is missing or stale', async () => {
  const paths = makePaths('/remote/wsl')
  const transport = new FakeTransport('wsl')
  assert.equal(await stopRuntime(transport, paths), false)
  assert.equal(transport.execCalls.length, 0)
  transport.files.set(paths.runFile, JSON.stringify({ pid: 1 }))
  assert.equal(await stopRuntime(transport, paths), false)
  assert.equal(transport.execCalls.length, 0)
})

test('stopRuntime (SSH) script is unchanged apart from the optional pidfile removal', async () => {
  const paths = makePaths('/remote/ssh')
  const transport = new FakeTransport('ssh')
  transport.files.set(
    paths.runFile,
    JSON.stringify({
      pid: 321,
      version: '0.3.0-rc.3',
      remotePort: 40000,
      localPort: 50563,
      launchUrl: 'http://127.0.0.1:40000/?token=t',
      token: 't',
      startedAt: '2026-12-17T00:00:00.000Z',
    }),
  )
  assert.equal(await stopRuntime(transport, paths), true)
  assert.equal(
    transport.execCalls[0].command,
    [
      'kill -TERM 321 2>/dev/null || true',
      'i=0; while kill -0 321 2>/dev/null && [ $i -lt 40 ]; do sleep 0.2; i=$((i+1)); done',
      'kill -KILL 321 2>/dev/null || true',
      `rm -f '${paths.runFile}'`,
      'true',
    ].join('; '),
  )
})
