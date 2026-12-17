import { spawnSync } from 'node:child_process'

import { decodeWslOutput } from './util.js'

export interface WslDistro {
  name: string
}

const CACHE_TTL_MS = 5000
let cache: { at: number; value: WslDistro[] } | undefined

export function parseWslDistroList(text: string): string[] {
  const names: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const name = rawLine.replace(/^\uFEFF/, '').trim()
    if (name === '') continue
    if (!names.includes(name)) names.push(name)
  }
  return names
}

export function clearWslDistroCache(): void {
  cache = undefined
}

/** Discover installed WSL distributions (Windows only; returns [] elsewhere). */
export function listWslDistros(options?: { force?: boolean }): WslDistro[] {
  if (process.platform !== 'win32') return []
  const nowMs = Date.now()
  if (options?.force !== true && cache !== undefined && nowMs - cache.at < CACHE_TTL_MS) {
    return cache.value
  }
  let value: WslDistro[] = []
  try {
    const result = spawnSync('wsl.exe', ['--list', '--quiet'], {
      windowsHide: true,
      timeout: 10000,
      env: { ...process.env, WSL_UTF8: '1' },
    })
    if (result.status === 0 && result.stdout !== undefined && result.stdout !== null) {
      const raw = Buffer.isBuffer(result.stdout) ? decodeWslOutput(result.stdout) : String(result.stdout)
      value = parseWslDistroList(raw).map((name) => ({ name }))
    }
  } catch {
    value = []
  }
  cache = { at: nowMs, value }
  return value
}
