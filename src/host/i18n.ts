import { en } from './locales/en.js'
import { zh } from './locales/zh.js'

export { LOCALE_HEADER } from '../shared/types.js'

export type HostLocale = 'zh' | 'en'
export type HostMessageKey = keyof typeof zh

export interface Translator {
  (key: HostMessageKey, params?: Record<string, unknown>): string
  readonly locale: HostLocale
  /** BCP 47 tag used for time formatting. */
  readonly tag: string
}

export function normalizeHostLocale(input: string | null | undefined): HostLocale {
  const value = (input ?? '').trim().toLowerCase()
  if (value === '') return 'zh'
  if (value === 'zh' || value.startsWith('zh-') || value.startsWith('zh_')) return 'zh'
  return 'en'
}

export function createTranslator(input?: string | null): Translator {
  const locale = normalizeHostLocale(input)
  const dict: Record<string, string> = locale === 'zh' ? zh : en
  const tag = locale === 'zh' ? 'zh-CN' : 'en-US'
  const translate = (key: HostMessageKey, params?: Record<string, unknown>): string => {
    const template = dict[key] ?? zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
  }
  Object.defineProperties(translate, {
    locale: { value: locale, enumerable: true },
    tag: { value: tag, enumerable: true },
  })
  return translate as Translator
}
