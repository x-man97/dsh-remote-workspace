import { homedir } from 'node:os'

export function shq(value: string): string {
  if (value === '') return "''"
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function expandTilde(value: string): string {
  const home = process.platform === 'win32' ? homedir() : (process.env.HOME ?? homedir())
  if (value === '~') return home
  if (value.startsWith('~/')) return `${home}${value.slice(1)}`
  return value
}

export function parseNodeVersion(text: string): [number, number, number] | undefined {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim())
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** DSH 0.3 requires Node `^24.22.3 || >=26.13.1`. */
export function nodeSatisfies(min24Minor = 22, min24Patch = 3): (versionText: string) => boolean {
  return (versionText: string): boolean => {
    const parsed = parseNodeVersion(versionText)
    if (parsed === undefined) return false
    const [major, minor, patch] = parsed
    if (major === 24) return minor > min24Minor || (minor === min24Minor && patch >= min24Patch)
    if (major === 26) return minor > 13 || (minor === 13 && patch >= 1)
    if (major === 25) return false
    return major > 26
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = parseNodeVersion(a) ?? [0, 0, 0]
  const pb = parseNodeVersion(b) ?? [0, 0, 0]
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function randomId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  const time = Date.now().toString(36)
  return `${prefix}-${time}${rand}`
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
