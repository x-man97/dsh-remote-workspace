import { en } from './locales/en.js'
import { de } from './locales/de.js'
import { es } from './locales/es.js'
import { fr } from './locales/fr.js'
import { ja } from './locales/ja.js'
import { pt } from './locales/pt.js'
import { ru } from './locales/ru.js'
import { zh } from './locales/zh.js'
import { LOCALE_TAGS, normalizeLocale, type SupportedLocale } from '../shared/locales.js'

export { LOCALE_HEADER } from '../shared/types.js'

export type HostLocale = SupportedLocale
export type HostMessageKey = keyof typeof zh

export interface Translator {
  (key: HostMessageKey, params?: Record<string, unknown>): string
  readonly locale: HostLocale
  /** BCP 47 tag used for time formatting. */
  readonly tag: string
}

export function normalizeHostLocale(input: string | null | undefined): HostLocale {
  return normalizeLocale(input, 'zh')
}

const DICTIONARIES: Record<HostLocale, Record<HostMessageKey, string>> = {
  zh,
  en,
  ja,
  es,
  fr,
  de,
  ru,
  pt,
}

export function createTranslator(input?: string | null): Translator {
  const locale = normalizeHostLocale(input)
  const dict = DICTIONARIES[locale]
  const tag = LOCALE_TAGS[locale]
  const translate = (key: HostMessageKey, params?: Record<string, unknown>): string => {
    const template = dict[key] ?? en[key] ?? zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
  }
  Object.defineProperties(translate, {
    locale: { value: locale, enumerable: true },
    tag: { value: tag, enumerable: true },
  })
  return translate as Translator
}
