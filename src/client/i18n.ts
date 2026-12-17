import { useSyncExternalStore } from 'react'

import { en } from './locales/en'
import { zh } from './locales/zh'

export const I18N_NAMESPACE = 'dsh-remote-workspace'

export type I18nKey = keyof typeof zh
export type ClientTranslator = (key: I18nKey, params?: Record<string, unknown>) => string

interface LocaleSnapshotLike {
  active: string
}

export interface LocaleServiceLike {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string
  subscribe(listener: () => void): () => void
  getLocale?(): LocaleSnapshotLike
  getSnapshot?(): LocaleSnapshotLike
}

let translator: ((key: string, params?: Record<string, unknown>) => string) | undefined
let activeLocale = 'zh'
let revision = 0
const listeners = new Set<() => void>()

function notify(): void {
  revision += 1
  for (const listener of [...listeners]) listener()
}

function readActive(locale: LocaleServiceLike): string {
  try {
    const snapshot = locale.getLocale?.() ?? locale.getSnapshot?.()
    if (snapshot !== undefined && typeof snapshot.active === 'string' && snapshot.active !== '') return snapshot.active
  } catch {
    // keep the previous value
  }
  return activeLocale
}

/** Register the zh/en dictionaries on the DSH locale service; returns the owning-effect disposer. */
export function installI18n(locale: LocaleServiceLike): () => void {
  const dispose = locale.register(I18N_NAMESPACE, { zh, en } as unknown as Record<string, Record<string, string>>)
  translator = locale.bind(I18N_NAMESPACE)
  const sync = (): void => {
    activeLocale = readActive(locale)
    notify()
  }
  sync()
  const unsubscribe = locale.subscribe(sync)
  return () => {
    unsubscribe()
    dispose()
    translator = undefined
  }
}

export function t(key: I18nKey, params?: Record<string, unknown>): string {
  if (translator !== undefined) return translator(key, params)
  const template: string = zh[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}

/** Active DSH locale id, sent to the host on API requests. */
export function activeLocaleId(): string {
  return activeLocale
}

/** BCP 47 tag of the active locale for time formatting. */
export function localeTag(): string {
  const value = activeLocale.toLowerCase()
  if (value === 'zh' || value.startsWith('zh-') || value.startsWith('zh_')) return 'zh-CN'
  if (value === 'en' || value.startsWith('en-') || value.startsWith('en_')) return 'en-US'
  return activeLocale
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getRevision(): number {
  return revision
}

/** Subscribe the calling component to locale switches and return the typed translate function. */
export function useI18n(): ClientTranslator {
  useSyncExternalStore(subscribe, getRevision, getRevision)
  return t
}
