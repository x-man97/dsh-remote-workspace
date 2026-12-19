import type {
  AttachCarrierConfig,
  AttachHostInput,
  AttachHostRecord,
  AttachSshConfig,
} from '../../shared/types.js'
import { ServiceError } from '../errors.js'
import type { Translator } from '../i18n.js'
import { randomId } from '../util.js'

const DOCKER_CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const DSH_HOME_RE = /^(?:\/|[A-Za-z]:[\\/])[^\0\r\n]*$/

export function isValidDockerContainerName(value: string): boolean {
  return DOCKER_CONTAINER_RE.test(value.trim())
}

export function carrierNeedsSsh(carrier: AttachCarrierConfig): boolean {
  return carrier.kind === 'ssh-tcp' || (carrier.kind === 'docker-exec' && carrier.via === 'ssh')
}

export function carrierKindLabel(carrier: AttachCarrierConfig): string {
  if (carrier.kind === 'ssh-tcp') return 'ssh-tcp'
  if (carrier.kind === 'local-tcp') return 'local-tcp'
  return `docker-exec-${carrier.via}`
}

function validPort(raw: unknown): number | undefined {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 65535) return undefined
  return value
}

export function normalizeSshConfig(raw: unknown): AttachSshConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const host = typeof r.host === 'string' ? r.host.trim() : ''
  const user = typeof r.user === 'string' ? r.user.trim() : ''
  const portValue = r.port === undefined ? 22 : validPort(r.port)
  if (host === '' || /\s/.test(host) || user === '' || /\s/.test(user) || portValue === undefined) return undefined
  const identityFile = typeof r.identityFile === 'string' ? r.identityFile.trim() : ''
  return {
    host,
    port: portValue,
    user,
    ...(identityFile === '' ? {} : { identityFile }),
  }
}

function normalizeCarrier(raw: unknown): AttachCarrierConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const kind = r.kind
  if (kind === 'ssh-tcp') {
    const targetHost = typeof r.targetHost === 'string' ? r.targetHost.trim() : '127.0.0.1'
    const targetPort = validPort(r.targetPort)
    if (targetHost === '' || /\s/.test(targetHost) || targetPort === undefined) return undefined
    return { kind, targetHost, targetPort }
  }
  if (kind === 'local-tcp') {
    const targetPort = validPort(r.targetPort)
    if (targetPort === undefined) return undefined
    return { kind, targetPort }
  }
  if (kind === 'docker-exec') {
    if (r.via !== 'ssh' && r.via !== 'local') return undefined
    const container = typeof r.container === 'string' ? r.container.trim() : ''
    const rawTargetHost = typeof r.targetHost === 'string' ? r.targetHost.trim() : ''
    const targetHost = rawTargetHost === '' ? '127.0.0.1' : rawTargetHost
    const targetPort = validPort(r.targetPort)
    const nodePath = typeof r.nodePath === 'string' ? r.nodePath.trim() : ''
    if (
      container === '' ||
      !DOCKER_CONTAINER_RE.test(container) ||
      targetPort === undefined ||
      /\s/.test(targetHost) ||
      targetHost.length > 255
    ) {
      return undefined
    }
    if (nodePath !== '' && /[\0\r\n]/.test(nodePath)) return undefined
    return {
      kind,
      via: r.via,
      container,
      ...(targetHost === '127.0.0.1' ? {} : { targetHost }),
      targetPort,
      ...(nodePath === '' ? {} : { nodePath }),
    }
  }
  return undefined
}

function normalizeDshHome(raw: unknown): { value?: string; valid: boolean } {
  if (raw === undefined || raw === null) return { valid: true }
  if (typeof raw !== 'string') return { valid: false }
  const trimmed = raw.trim()
  if (trimmed === '') return { valid: true }
  if (!DSH_HOME_RE.test(trimmed)) return { valid: false }
  return { value: trimmed, valid: true }
}

/** Tolerant loader for `attach-hosts.json`: invalid records are dropped instead of failing the whole file. */
export function normalizeAttachRecord(raw: unknown): AttachHostRecord | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const name = typeof r.name === 'string' ? r.name.trim() : ''
  if (id === '' || name === '') return undefined
  const carrier = normalizeCarrier(r.carrier)
  if (carrier === undefined) return undefined
  const ssh = normalizeSshConfig(r.ssh)
  if (carrierNeedsSsh(carrier) && ssh === undefined) return undefined
  const dshHome = normalizeDshHome(r.dshHome)
  if (!dshHome.valid) return undefined
  return {
    id,
    name,
    createdAt: typeof r.createdAt === 'number' && r.createdAt > 0 ? r.createdAt : 0,
    ...(carrierNeedsSsh(carrier) && ssh !== undefined ? { ssh } : {}),
    carrier,
    ...(dshHome.value === undefined ? {} : { dshHome: dshHome.value }),
  }
}

function invalid(t: Translator): never {
  throw new ServiceError('INVALID_ATTACH_CONFIG', t('attach.error.invalidConfig'))
}

function parseCarrier(raw: unknown, t: Translator): AttachCarrierConfig {
  const carrier = normalizeCarrier(raw)
  if (carrier === undefined) invalid(t)
  return carrier
}

function parseSsh(raw: unknown, fallback: AttachSshConfig | undefined, t: Translator): AttachSshConfig {
  if (raw === undefined && fallback !== undefined) return { ...fallback }
  const ssh = normalizeSshConfig(raw)
  if (ssh === undefined) invalid(t)
  return ssh
}

function parseDshHome(raw: unknown, existing: string | undefined, t: Translator): string | undefined {
  if (raw === undefined) return existing
  const result = normalizeDshHome(raw)
  if (!result.valid) invalid(t)
  return result.value
}

function tokenFromLaunchUrl(raw: unknown, t: Translator): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') invalid(t)
  const value = raw.trim()
  if (value === '') return undefined
  try {
    const url = new URL(value)
    const token = url.searchParams.get('token')
    if (token === null || token === '') invalid(t)
    return token
  } catch (error) {
    if (error instanceof ServiceError) throw error
    invalid(t)
  }
}

/**
 * Validate browser input for create/update. Secret values are returned separately so the caller can
 * merge them into `machine-secrets.json` without ever writing them into `attach-hosts.json`.
 */
export function parseAttachHostInput(
  input: AttachHostInput,
  existing: AttachHostRecord | undefined,
  t: Translator,
): {
  record: AttachHostRecord
  password?: string
  clearPassword: boolean
  token?: string
  clearToken: boolean
} {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) invalid(t)
  const carrier = parseCarrier(input.carrier, t)
  const needsSsh = carrierNeedsSsh(carrier)
  const ssh = needsSsh ? parseSsh(input.ssh, existing?.ssh, t) : undefined
  const dshHome = parseDshHome(input.dshHome, existing?.dshHome, t)
  const nameRaw = input.name === undefined ? (existing?.name ?? '') : typeof input.name === 'string' ? input.name.trim() : ''
  if (existing !== undefined && nameRaw === '') invalid(t)
  const defaultName = needsSsh && ssh !== undefined
    ? ssh.host
    : carrier.kind === 'docker-exec'
      ? carrier.container
      : 'local'
  const name = nameRaw === '' ? defaultName : nameRaw
  if (name === '' || /[\0\r\n]/.test(name)) invalid(t)
  const record: AttachHostRecord = existing === undefined
    ? {
        id: `attach:${randomId('h').slice(2)}`,
        name,
        createdAt: Date.now(),
        ...(ssh === undefined ? {} : { ssh }),
        carrier,
        ...(dshHome === undefined ? {} : { dshHome }),
      }
    : {
        ...existing,
        name,
        ...(ssh === undefined ? {} : { ssh }),
        carrier,
        ...(dshHome === undefined ? {} : { dshHome }),
      }
  if (existing !== undefined && ssh === undefined) {
    // Drop a previously saved SSH block when switching to a local carrier.
    delete (record as { ssh?: AttachSshConfig }).ssh
  }
  if (existing !== undefined && dshHome === undefined) {
    delete (record as { dshHome?: string }).dshHome
  }
  const urlToken = tokenFromLaunchUrl(input.launchUrl, t)
  let token: string | undefined
  if (input.token !== undefined) {
    if (typeof input.token !== 'string') invalid(t)
    const trimmed = input.token.trim()
    if (trimmed !== '') token = trimmed
  }
  if (token === undefined) token = urlToken
  let password: string | undefined
  if (input.password !== undefined) {
    if (typeof input.password !== 'string') invalid(t)
    if (input.password !== '') password = input.password
  }
  return {
    record,
    ...(password === undefined ? {} : { password }),
    clearPassword: input.clearPassword === true,
    ...(token === undefined ? {} : { token }),
    clearToken: input.clearToken === true,
  }
}
