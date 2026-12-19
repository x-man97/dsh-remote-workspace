import type {
  ApplyRequest,
  AttachHostInput,
  DockerRuntimeDetectionInput,
  PlanRequest,
  RemoteDockerScanInput,
  Settings,
} from '../shared/types.js'
import { ROUTE_PREFIX } from '../shared/types.js'
import { ServiceError } from './errors.js'
import type { LocalDownloadService } from './local-download.js'
import type { LocalFilePicker } from './local-pick.js'
import { createTranslator, LOCALE_HEADER, type Translator } from './i18n.js'
import type { RemoteWorkspaceService } from './service.js'
import { errorMessage } from './util.js'

interface RouteDef {
  path: string
  methods: ('GET' | 'POST' | 'PUT' | 'DELETE')[]
  requestBody: 'buffered' | 'stream'
  fetch: (request: Request) => Promise<Response>
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function readJson(request: Request, t: Translator): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (text.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ServiceError('INVALID_BODY', t('error.invalidJson'))
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ServiceError('INVALID_BODY', t('error.invalidBodyObject'))
  }
  return parsed as Record<string, unknown>
}

function requireString(body: Record<string, unknown>, key: string, t: Translator): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim() === '') throw new ServiceError('INVALID_BODY', t('error.missingParam', { key }))
  return value
}

function statusOf(error: unknown): number {
  if (error instanceof ServiceError) {
    if (error.code === 'UNKNOWN_MACHINE' || error.code === 'UNKNOWN_WORKSPACE' || error.code === 'UNKNOWN_OPERATION') {
      return 404
    }
    return 400
  }
  return 500
}

function handler(
  fn: (request: Request, body: Record<string, unknown>, t: Translator) => Promise<unknown> | unknown,
): RouteDef['fetch'] {
  return async (request: Request): Promise<Response> => {
    const t = createTranslator(request.headers.get(LOCALE_HEADER))
    try {
      const body = request.method === 'GET' ? {} : await readJson(request, t)
      const value = await fn(request, body, t)
      return json(200, { ok: true, value })
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : 'INTERNAL'
      return json(statusOf(error), { ok: false, error: { code, message: errorMessage(error) } })
    }
  }
}

export function registerRoutes(service: RemoteWorkspaceService, picker: LocalFilePicker, downloader: LocalDownloadService): RouteDef[] {
  return [
    {
      path: `${ROUTE_PREFIX}/state`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handler(async (_request, _body, t) => service.getStateView(t.locale)),
    },
    {
      path: `${ROUTE_PREFIX}/settings`,
      methods: ['GET', 'PUT'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body) => {
        if (Object.keys(body).length === 0) return service.getSettings()
        return service.updateSettings(body as Partial<Settings>)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/credentials/status`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handler(async (request, _body, t) => {
        const mode = new URL(request.url).searchParams.get('mode')
        return service.getCredentialStatus(
          t,
          mode === 'local-env' || mode === 'local-proxy' || mode === 'remote-native' ? mode : undefined,
        )
      }),
    },
    {
      path: `${ROUTE_PREFIX}/machines`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) =>
        service.addManualMachine(
          {
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.host === 'string' ? { host: body.host } : {}),
            ...(typeof body.port === 'number' ? { port: body.port } : {}),
            ...(typeof body.user === 'string' ? { user: body.user } : {}),
            ...(typeof body.identityFile === 'string' ? { identityFile: body.identityFile } : {}),
            ...(typeof body.password === 'string' ? { password: body.password } : {}),
            ...(body.installNetwork === 'direct' || body.installNetwork === 'tunnel'
              ? { installNetwork: body.installNetwork }
              : {}),
            ...(typeof body.npmRegistry === 'string' ? { npmRegistry: body.npmRegistry } : {}),
            ...(typeof body.nodeMirror === 'string' ? { nodeMirror: body.nodeMirror } : {}),
            ...(body.envVars !== undefined ? { envVars: body.envVars as Record<string, string> } : {}),
            ...(body.credentialMode === 'local-env' ||
            body.credentialMode === 'local-proxy' ||
            body.credentialMode === 'remote-native'
              ? { credentialMode: body.credentialMode }
              : {}),
          },
          t,
        ),
      ),
    },
    {
      path: `${ROUTE_PREFIX}/machines/remove`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        service.removeManualMachine(requireString(body, 'id', t), t)
        return { removed: true }
      }),
    },
    {
      path: `${ROUTE_PREFIX}/attach-hosts`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => service.addAttachHost(body as unknown as AttachHostInput, t)),
    },
    {
      path: `${ROUTE_PREFIX}/attach-hosts/update`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const id = requireString(body, 'id', t)
        return service.updateAttachHost(id, body as unknown as AttachHostInput, t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/attach-hosts/remove`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        service.removeAttachHost(requireString(body, 'id', t), t)
        return { removed: true }
      }),
    },
    {
      path: `${ROUTE_PREFIX}/local-docker/containers`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handler(async () => service.listLocalDockerContainers()),
    },
    {
      path: `${ROUTE_PREFIX}/remote-docker/containers`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const input: RemoteDockerScanInput = {
          ...(body.ssh !== undefined ? { ssh: body.ssh as RemoteDockerScanInput['ssh'] } : {}),
          ...(typeof body.password === 'string' ? { password: body.password } : {}),
          ...(typeof body.attachHostId === 'string' ? { attachHostId: body.attachHostId } : {}),
        }
        return service.scanRemoteDockerContainers(input, t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/docker-runtime/detect`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const input: DockerRuntimeDetectionInput = {
          via: body.via === 'ssh' ? 'ssh' : 'local',
          container: typeof body.container === 'string' ? body.container : '',
          ...(body.ssh !== undefined ? { ssh: body.ssh as DockerRuntimeDetectionInput['ssh'] } : {}),
          ...(typeof body.password === 'string' ? { password: body.password } : {}),
          ...(typeof body.attachHostId === 'string' ? { attachHostId: body.attachHostId } : {}),
        }
        return service.detectDockerRuntime(input, t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/machines/hidden`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) =>
        service.setMachineHidden(requireString(body, 'machineId', t), body.hidden === true, t),
      ),
    },
    {
      path: `${ROUTE_PREFIX}/machines/connection`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) =>
        service.updateMachineConnection(
          requireString(body, 'machineId', t),
          {
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.host === 'string' ? { host: body.host } : {}),
            ...(typeof body.port === 'number' ? { port: body.port } : {}),
            ...(typeof body.user === 'string' ? { user: body.user } : {}),
            ...(typeof body.identityFile === 'string' ? { identityFile: body.identityFile } : {}),
            ...(typeof body.password === 'string' ? { password: body.password } : {}),
          },
          t,
        ),
      ),
    },
    {
      path: `${ROUTE_PREFIX}/machines/config`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) =>
        service.setMachineConfig(
          requireString(body, 'machineId', t),
          {
            ...(body.installNetwork !== undefined ? { installNetwork: body.installNetwork } : {}),
            ...(body.npmRegistry !== undefined ? { npmRegistry: body.npmRegistry } : {}),
            ...(body.nodeMirror !== undefined ? { nodeMirror: body.nodeMirror } : {}),
            ...(body.envVars !== undefined ? { envVars: body.envVars } : {}),
            ...(body.credentialMode !== undefined ? { credentialMode: body.credentialMode } : {}),
          },
          t,
        ),
      ),
    },
    {
      path: `${ROUTE_PREFIX}/workspaces/remote`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => ({
        workspaces: await service.getRemoteWorkspaces(requireString(body, 'machineId', t), t),
      })),
    },
    {
      path: `${ROUTE_PREFIX}/connect`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => ({ opId: service.connect(requireString(body, 'machineId', t), t) })),
    },
    {
      path: `${ROUTE_PREFIX}/connect/abort`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => ({
        aborted: service.abortConnect(requireString(body, 'machineId', t), t),
      })),
    },
    {
      path: `${ROUTE_PREFIX}/disconnect`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        service.disconnect(requireString(body, 'machineId', t))
        return { disconnected: true }
      }),
    },
    {
      path: `${ROUTE_PREFIX}/runtime/stop`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => ({ opId: service.stopRuntime(requireString(body, 'machineId', t), t) })),
    },
    {
      path: `${ROUTE_PREFIX}/open`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => service.openWindow(requireString(body, 'machineId', t), t)),
    },
    {
      path: `${ROUTE_PREFIX}/plugins`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => service.getRemotePluginsView(requireString(body, 'machineId', t), t)),
    },
    {
      path: `${ROUTE_PREFIX}/plugins/plan`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const machineId = requireString(body, 'machineId', t)
        const request: PlanRequest = {
          plugins: Array.isArray(body.plugins) ? (body.plugins as PlanRequest['plugins']) : [],
          conflictPolicy: body.conflictPolicy === 'overwriteRemote' ? 'overwriteRemote' : 'keepRemote',
        }
        return service.plan(machineId, request, t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/plugins/apply`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const machineId = requireString(body, 'machineId', t)
        const request: ApplyRequest = {
          plugins: Array.isArray(body.plugins) ? (body.plugins as ApplyRequest['plugins']) : [],
          conflictPolicy: body.conflictPolicy === 'overwriteRemote' ? 'overwriteRemote' : 'keepRemote',
        }
        const autoApproveBuilds = body.autoApproveBuilds === true
        const confirmExternal = body.confirmExternal === true
        const planId = typeof body.planId === 'string' && body.planId.trim() !== '' ? body.planId.trim() : undefined
        if (planId !== undefined) {
          const approvedBuilds = Array.isArray(body.approvedBuilds)
            ? body.approvedBuilds.filter((item): item is string => typeof item === 'string')
            : undefined
          return {
            opId: await service.applyPlan(planId, {
              autoApproveBuilds,
              confirmExternal,
              ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
            }, t),
          }
        }
        return { opId: service.apply(machineId, request, { autoApproveBuilds, confirmExternal }, t) }
      }),
    },
    {
      path: `${ROUTE_PREFIX}/ui-events`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handler(async (request) => {
        const url = new URL(request.url)
        const sinceRaw = Number(url.searchParams.get('since') ?? '0')
        const waitRaw = Number(url.searchParams.get('wait') ?? '25000')
        const since = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.floor(sinceRaw) : 0
        const wait = Number.isFinite(waitRaw) ? Math.max(0, Math.min(Math.floor(waitRaw), 25000)) : 25000
        return service.subscribeUiEvents(since, wait, request.signal)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/remote-bridge/pick`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) =>
        picker.pick(
          {
            prompt: t('pick.prompt'),
            multiple: body.multiple === true,
            directory: body.directory === true,
          },
          t,
        ),
      ),
    },
    {
      path: `${ROUTE_PREFIX}/remote-bridge/chunk`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const pickId = requireString(body, 'pickId', t)
        if (
          typeof body.fileIndex !== 'number' ||
          typeof body.offset !== 'number' ||
          typeof body.length !== 'number'
        ) {
          throw new ServiceError('PICK_INVALID', t('error.pickInvalid'))
        }
        return picker.readChunk(pickId, body.fileIndex, body.offset, body.length, t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/remote-bridge/download/begin`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name : 'download'
        return downloader.begin(name, t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/remote-bridge/download/append`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => {
        const downloadId = requireString(body, 'downloadId', t)
        const data = body.data
        if (typeof data !== 'string' || data.length > 16 * 1024 * 1024) {
          throw new ServiceError('DOWNLOAD_INVALID', t('error.downloadInvalid'))
        }
        return downloader.append(downloadId, Buffer.from(data, 'base64'), t)
      }),
    },
    {
      path: `${ROUTE_PREFIX}/remote-bridge/download/finish`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => downloader.finish(requireString(body, 'downloadId', t), t)),
    },
    {
      path: `${ROUTE_PREFIX}/remote-bridge/download/abort`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler(async (_request, body, t) => ({
        aborted: await downloader.abort(requireString(body, 'downloadId', t)),
      })),
    },
    {
      path: `${ROUTE_PREFIX}/operation`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handler(async (request, _body, t) => {
        const opId = new URL(request.url).searchParams.get('opId')
        if (opId === null || opId === '') throw new ServiceError('INVALID_BODY', t('error.missingParam', { key: 'opId' }))
        return service.getOperation(opId, t)
      }),
    },
  ]
}
