import { LOCALE_HEADER, ROUTE_PREFIX, type ApiResult } from '../shared/types'
import { activeLocaleId, t } from './i18n'

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${ROUTE_PREFIX}${path}`, {
      method,
      credentials: 'same-origin',
      headers: {
        [LOCALE_HEADER]: activeLocaleId(),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    throw new ApiError('NETWORK', t('api.networkError', { message: error instanceof Error ? error.message : String(error) }))
  }
  let parsed: ApiResult<T> | undefined
  try {
    parsed = (await response.json()) as ApiResult<T>
  } catch {
    parsed = undefined
  }
  if (parsed === undefined) {
    throw new ApiError(`HTTP_${response.status}`, t('api.httpError', { status: response.status }))
  }
  if (!parsed.ok) {
    throw new ApiError(parsed.error.code, parsed.error.message)
  }
  return parsed.value
}

export const apiGet = <T,>(path: string): Promise<T> => request<T>('GET', path)
export const apiPost = <T,>(path: string, body: unknown = {}): Promise<T> => request<T>('POST', path, body)
export const apiPut = <T,>(path: string, body: unknown): Promise<T> => request<T>('PUT', path, body)
