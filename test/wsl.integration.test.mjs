/**
 * Real WSL2 integration test (Windows + WSL2 only; skipped everywhere else).
 *
 * Run on a Windows host with WSL2:
 *   $env:DRW_WSL_IT_DISTRO = "Ubuntu-22.04"
 *   npm test
 *
 * Optional env vars:
 *   DRW_WSL_IT_ROOT       isolated managed root inside the distro (default ~/.dsh-remote-workspace-wsl-it)
 *   DRW_WSL_IT_PROFILE    profile name (default remote)
 *   DRW_WSL_IT_DSH_VERSION remote DSH version to provision (default 0.3.0-rc.3)
 *   DRW_WSL_IT_LOCALE     host locale (default en)
 *
 * First run provisions Node/DSH inside the isolated root and can take several minutes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createTranslator } from '../lib/host/i18n.js'
import { RemoteApi } from '../lib/host/remote-api/client.js'
import {
  ensureProfile,
  ensureRuntime,
  isPidAlive,
  probeRemote,
  readRunInfo,
  resolveRemotePaths,
  startRuntime,
  stopRuntime,
} from '../lib/host/runtime/manager.js'
import { allocateLocalPort, Tunnel } from '../lib/host/tunnel/forward.js'
import { REMOTE_DSH_VERSION, REMOTE_PNPM_VERSION } from '../lib/shared/types.js'
import { WslTransport } from '../lib/host/wsl/transport.js'

const distro = process.env.DRW_WSL_IT_DISTRO ?? ''
const skip =
  process.platform !== 'win32'
    ? 'requires Windows with WSL2 (set DRW_WSL_IT_DISTRO to a distro name)'
    : distro === ''
      ? 'set DRW_WSL_IT_DISTRO to a WSL distro name (e.g. Ubuntu-22.04)'
      : false

test(
  'WSL2 integration: detached remote runtime survives, serves RemoteApi, and stops cleanly',
  { skip, timeout: 900000 },
  async () => {
    const t = createTranslator(process.env.DRW_WSL_IT_LOCALE ?? 'en')
    const transport = await WslTransport.connect(distro, t)
    const logs = []
    const log = (line) => logs.push(line)
    let tunnel
    let paths
    let run
    try {
      const home = (await transport.runCommand('echo "$HOME"', { timeoutMs: 30000 })).stdout.trim()
      assert.ok(home.startsWith('/'), 'could not resolve the WSL home directory')
      const dshVersion = process.env.DRW_WSL_IT_DSH_VERSION ?? REMOTE_DSH_VERSION
      const settings = {
        defaultSyncConfig: false,
        defaultSyncData: false,
        defaultConflictPolicy: 'keepRemote',
        windowMode: 'overlay',
        remoteRoot: process.env.DRW_WSL_IT_ROOT ?? '~/.dsh-remote-workspace-wsl-it',
        profileName: process.env.DRW_WSL_IT_PROFILE ?? 'remote',
        installStrategy: 'auto',
        dshVersionOverride: dshVersion,
      }
      paths = resolveRemotePaths(home, settings, dshVersion)
      const probe = await probeRemote(transport, t)
      const runtime = await ensureRuntime(transport, paths, probe, {
        pnpmVersion: REMOTE_PNPM_VERSION,
        log,
        t,
      })
      await ensureProfile(transport, paths, runtime, log, t)
      // Clean leftovers from an interrupted earlier run in the isolated test root.
      await stopRuntime(transport, paths).catch(() => false)

      const localPort = await allocateLocalPort(t)
      run = await startRuntime(transport, paths, runtime, localPort, {
        log,
        startupTimeoutMs: 180000,
        t,
      })
      assert.ok(Number.isInteger(run.pid) && run.pid > 0)
      const pid = run.pid
      const pidFile = run.pidFile

      // The old nohup launcher died as soon as the short-lived wsl.exe session exited; waiting past that window
      // proves the runtime was detached into its own session.
      await new Promise((resolve) => setTimeout(resolve, 4000))
      assert.equal(await isPidAlive(transport, pid), true, 'detached DSH process must stay alive')
      const sftp = await transport.sftp()
      const logText = (await sftp.readFile(paths.logFile)).toString('utf8')
      assert.match(logText, /dsh web:\s*https?:\/\//)

      tunnel = new Tunnel(localPort, transport, run.remotePort, t)
      await tunnel.start()
      const api = await RemoteApi.connect(localPort, run.token, t)
      const plugins = await api.listPlugins(t)
      assert.ok(Array.isArray(plugins), 'RemoteApi.connect + listPlugins should succeed')
      await tunnel.close()
      tunnel = undefined

      assert.equal(await stopRuntime(transport, paths), true)
      run = undefined
      assert.equal(await readRunInfo(transport, paths), undefined)
      assert.equal(await sftp.stat(paths.runFile), undefined)
      if (pidFile !== undefined) assert.equal(await sftp.stat(pidFile), undefined)
      let alive = true
      for (let i = 0; i < 40; i += 1) {
        alive = await isPidAlive(transport, pid)
        if (!alive) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      assert.equal(alive, false, 'stopRuntime must terminate the detached process')
    } finally {
      if (tunnel !== undefined) await tunnel.close().catch(() => undefined)
      if (run !== undefined && paths !== undefined) await stopRuntime(transport, paths).catch(() => undefined)
      transport.end()
    }
  },
)
