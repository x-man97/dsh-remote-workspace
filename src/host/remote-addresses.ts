import { isIPv4 } from 'node:net'

import type { RemoteNetworkAddress } from '../shared/types.js'
import type { Translator } from './i18n.js'
import type { RemoteTransport } from './transport.js'
import { shq } from './util.js'

const MARKER = 'DRW_NETWORK_ADDRESSES='
export const REMOTE_NETWORK_ADDRESS_SCRIPT =
  "(function(){const os=require('node:os');const out=[];for(const [name,list] of Object.entries(os.networkInterfaces())){for(const item of list||[]){if((item.family==='IPv4'||item.family===4)&&!item.internal&&!String(item.address).startsWith('169.254.'))out.push({name,address:item.address})}}process.stdout.write('DRW_NETWORK_ADDRESSES='+JSON.stringify(out)+'\\n')})()"
export const REMOTE_NETWORK_ADDRESS_SHELL = [
  'if command -v ip >/dev/null 2>&1; then',
  '  ip -4 -o addr show scope global 2>/dev/null || true',
  'elif command -v ifconfig >/dev/null 2>&1; then',
  '  ifconfig 2>/dev/null || true',
  'elif [ -x /sbin/ifconfig ]; then',
  '  /sbin/ifconfig 2>/dev/null || true',
  'fi',
].join('\n')

function normalizeAddresses(entries: Iterable<{ name: string; address: string }>): RemoteNetworkAddress[] {
  const seen = new Set<string>()
  const result: RemoteNetworkAddress[] = []
  for (const entry of entries) {
    const name = entry.name.trim()
    const address = entry.address.trim()
    if (
      name === '' ||
      /^lo\d*$/i.test(name) ||
      !isIPv4(address) ||
      address === '0.0.0.0' ||
      address.startsWith('127.') ||
      address.startsWith('169.254.') ||
      seen.has(address)
    ) {
      continue
    }
    seen.add(address)
    result.push({ name, address })
  }
  return result.sort((left, right) => left.address.localeCompare(right.address) || left.name.localeCompare(right.name))
}

/** Parse the marked JSON line emitted by the remote `os.networkInterfaces()` probe. */
export function parseRemoteNetworkAddresses(output: string): RemoteNetworkAddress[] | undefined {
  const line = output
    .split(/\r?\n/)
    .reverse()
    .find((item) => item.startsWith(MARKER))
  if (line === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(MARKER.length))
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const entries: Array<{ name: string; address: string }> = []
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const address = typeof record.address === 'string' ? record.address.trim() : ''
    entries.push({ name, address })
  }
  return normalizeAddresses(entries)
}

/** Parse Linux `ip -4 -o addr` or `ifconfig` output into remote NIC suggestions. */
export function parseRemoteNetworkAddressesText(output: string): RemoteNetworkAddress[] {
  const entries: Array<{ name: string; address: string }> = []
  for (const match of output.matchAll(/^\s*\d+:\s+([^\s:]+)\s+inet\s+(\d+(?:\.\d+){3})\//gm)) {
    entries.push({ name: match[1] ?? '', address: match[2] ?? '' })
  }
  let current = ''
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const header = /^([A-Za-z0-9_.-]+):\s+flags=/.exec(line)
    if (header !== null) {
      current = header[1] ?? ''
      continue
    }
    const inet = /^\s*inet(?:\s+addr:)?\s+(\d+(?:\.\d+){3})\b/.exec(line)
    if (inet !== null && current !== '') entries.push({ name: current, address: inet[1] ?? '' })
  }
  return normalizeAddresses(entries)
}

/** Read the remote host's non-loopback IPv4 addresses using the managed runtime's Node. */
export async function listRemoteNetworkAddresses(
  transport: RemoteTransport,
  nodePath: string,
  t: Translator,
): Promise<RemoteNetworkAddress[]> {
  const result = await transport.runCommand(
    `${shq(nodePath)} -e ${shq(REMOTE_NETWORK_ADDRESS_SCRIPT)}`,
    { timeoutMs: 20000 },
  )
  const addresses = parseRemoteNetworkAddresses(result.stdout)
  if (result.code !== 0 || addresses === undefined) {
    const detail = (result.stderr || result.stdout).trim().slice(-500) || `exit ${result.code}`
    throw new Error(t('error.remoteAddressesFailed', { detail }))
  }
  return addresses
}

/** Read addresses over any POSIX remote shell, without requiring the managed runtime or Node. */
export async function listRemoteNetworkAddressesShell(
  transport: RemoteTransport,
  t: Translator,
): Promise<RemoteNetworkAddress[]> {
  const result = await transport.runCommand(REMOTE_NETWORK_ADDRESS_SHELL, { timeoutMs: 20000 })
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-500) || `exit ${result.code}`
    throw new Error(t('error.remoteAddressesFailed', { detail }))
  }
  return parseRemoteNetworkAddressesText(result.stdout)
}
