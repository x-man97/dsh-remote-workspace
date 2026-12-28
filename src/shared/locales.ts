/** Languages shipped by DSH, in the catalog order. */
export const SUPPORTED_LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] as const

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

export const DEFAULT_LOCALE: SupportedLocale = 'zh'
export const FALLBACK_LOCALE: SupportedLocale = 'en'

export const LOCALE_LABELS: Record<SupportedLocale, string> = {
  zh: '中文',
  en: 'English',
  ja: '日本語',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  ru: 'Русский',
  pt: 'Português',
}

/** BCP 47 tags for date/time formatting. */
export const LOCALE_TAGS: Record<SupportedLocale, string> = {
  zh: 'zh-CN',
  en: 'en-US',
  ja: 'ja-JP',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ru: 'ru-RU',
  pt: 'pt-BR',
}

/** Keys used by DSH's localized plugin metadata (`LocalizedText`). */
export const LOCALE_TEXT_KEYS: Record<SupportedLocale, readonly string[]> = {
  zh: ['zh', 'zh-CN', 'zh_CN'],
  en: ['en', 'en-US', 'en_US'],
  ja: ['ja', 'ja-JP', 'ja_JP'],
  es: ['es', 'es-ES', 'es_ES'],
  fr: ['fr', 'fr-FR', 'fr_FR'],
  de: ['de', 'de-DE', 'de_DE'],
  ru: ['ru', 'ru-RU', 'ru_RU'],
  pt: ['pt', 'pt-BR', 'pt_BR', 'pt-PT', 'pt_PT'],
}

/**
 * Normalize a DSH locale id, accepting BCP 47 region/script variants and
 * underscore separators. An empty value uses `fallback`; unknown languages
 * use English, matching DSH's own fallback.
 */
export function normalizeLocale(
  input: string | null | undefined,
  fallback: SupportedLocale = DEFAULT_LOCALE,
): SupportedLocale {
  const value = (input ?? '').trim().toLowerCase().replace(/_/g, '-')
  if (value === '') return fallback
  const primary = value.split('-')[0] ?? ''
  return (SUPPORTED_LOCALES as readonly string[]).includes(primary)
    ? (primary as SupportedLocale)
    : FALLBACK_LOCALE
}

/** Lookup order for DSH's `LocalizedText` objects: active locale, English, Chinese. */
export function localeTextKeys(locale: SupportedLocale): string[] {
  const keys = [...LOCALE_TEXT_KEYS[locale]]
  for (const fallback of [FALLBACK_LOCALE, DEFAULT_LOCALE]) {
    if (fallback !== locale) keys.push(...LOCALE_TEXT_KEYS[fallback])
  }
  return [...new Set(keys)]
}
