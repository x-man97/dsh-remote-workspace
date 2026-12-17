import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface SshConfigHost {
  alias: string
  host: string
  port: number
  user: string
  identityFile?: string
}

function unquote(value: string): string {
  const v = value.trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
  return v
}

function splitTokens(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: string | undefined
  for (const ch of line) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current !== '') {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current !== '') tokens.push(current)
  return tokens
}

/** Minimal ~/.ssh/config reader: concrete Host aliases plus common directives. */
export function parseSshConfig(text: string, home = homedir()): SshConfigHost[] {
  const hosts: SshConfigHost[] = []
  let current: Partial<SshConfigHost> & { aliases?: string[] } | undefined
  const flush = (): void => {
    if (current?.aliases === undefined) return
    for (const alias of current.aliases) {
      if (/[*?!]/.test(alias) || alias === '') continue
      hosts.push({
        alias,
        host: current.host ?? alias,
        port: current.port ?? 22,
        user: current.user ?? process.env.USER ?? '',
        ...(current.identityFile === undefined ? {} : { identityFile: current.identityFile }),
      })
    }
    current = undefined
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = /^([A-Za-z]+)\s*=\s*(.+)$/.exec(line)
    const tokens = eq !== null ? [eq[1] ?? '', eq[2] ?? ''] : splitTokens(line)
    const key = (tokens[0] ?? '').toLowerCase()
    const value = tokens.slice(1).join(' ')
    if (key === 'host') {
      flush()
      current = { aliases: tokens.slice(1) }
      continue
    }
    if (current === undefined) continue
    if (key === 'hostname') current.host = unquote(value)
    else if (key === 'user') current.user = unquote(value)
    else if (key === 'port') {
      const port = Number(unquote(value))
      if (Number.isInteger(port) && port > 0 && port < 65536) current.port = port
    } else if (key === 'identityfile') {
      let file = unquote(value)
      if (file.startsWith('~/')) file = join(home, file.slice(2))
      current.identityFile = file
    }
  }
  flush()
  return hosts
}

export function readSshConfigHosts(home = homedir()): SshConfigHost[] {
  const file = join(home, '.ssh', 'config')
  if (!existsSync(file)) return []
  try {
    return parseSshConfig(readFileSync(file, 'utf8'), home)
  } catch {
    return []
  }
}
