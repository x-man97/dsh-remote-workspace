import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { transformSync } from 'esbuild'

import { createTranslator, normalizeHostLocale } from '../lib/host/i18n.js'
import { normalizeRemoteBundles } from '../lib/host/plugins/remote.js'
import { LOCALE_TAGS, SUPPORTED_LOCALES } from '../lib/shared/locales.js'

function loadClientLocale(locale) {
  const filename = fileURLToPath(new URL(`../src/client/locales/${locale}.ts`, import.meta.url))
  const source = readFileSync(filename, 'utf8')
  const commonjs = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node22' }).code
  const module = { exports: {} }
  vm.runInNewContext(commonjs, { module, exports: module.exports })
  return module.exports[locale]
}

function placeholders(value) {
  return [...value.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((match) => match[0]).sort()
}

test('normalization accepts every DSH locale and its regional variants', () => {
  for (const locale of SUPPORTED_LOCALES) {
    assert.equal(normalizeHostLocale(locale), locale)
    assert.equal(normalizeHostLocale(`${locale}-${locale.toUpperCase()}`), locale)
    assert.equal(normalizeHostLocale(`${locale}_${locale.toUpperCase()}`), locale)
  }
  assert.equal(normalizeHostLocale(''), 'zh')
  assert.equal(normalizeHostLocale(undefined), 'zh')
  assert.equal(normalizeHostLocale('ko-KR'), 'en', 'unknown languages fall back to English')
})

test('host translator covers every DSH locale with matching keys, placeholders and tags', async () => {
  const { zh } = await import('../lib/host/locales/zh.js')
  const zhKeys = Object.keys(zh).sort()
  const enTemplate = (await import('../lib/host/locales/en.js')).en
  for (const locale of SUPPORTED_LOCALES) {
    const mod = await import(`../lib/host/locales/${locale}.js`)
    const dict = mod[locale]
    assert.deepEqual(Object.keys(dict).sort(), zhKeys, `${locale} key set`)
    for (const key of zhKeys) {
      assert.equal(typeof dict[key], 'string', `${locale}.${key} must be a string`)
      assert.notEqual(dict[key], '', `${locale}.${key} must not be empty`)
      assert.deepEqual(placeholders(dict[key]), placeholders(enTemplate[key]), `${locale}.${key} placeholders`)
    }
    assert.match(dict['cmd.help'], /\/remote-workspace/, `${locale} help keeps slash commands`)
    assert.ok(dict['cmd.help'].includes('\n'), `${locale} help is multiline`)
    const translator = createTranslator(locale)
    assert.equal(translator.locale, locale)
    assert.equal(translator.tag, LOCALE_TAGS[locale])
    assert.equal(translator('common.unknown'), dict['common.unknown'])
  }
  // Every non-Chinese language must actually be translated rather than copied from English.
  for (const locale of SUPPORTED_LOCALES.filter((item) => item !== 'en' && item !== 'zh')) {
    const dict = (await import(`../lib/host/locales/${locale}.js`))[locale]
    const same = Object.keys(enTemplate).filter((key) => dict[key] === enTemplate[key]).length
    assert.ok(same < Object.keys(enTemplate).length * 0.35, `${locale} should translate most strings`)
  }
})

test('client dictionaries cover every DSH locale with matching keys and placeholders', () => {
  const reference = loadClientLocale('zh')
  const referenceKeys = Object.keys(reference).sort()
  const referencePlaceholders = Object.fromEntries(
    Object.entries(reference).map(([key, value]) => [key, placeholders(value)]),
  )
  for (const locale of SUPPORTED_LOCALES) {
    const dict = loadClientLocale(locale)
    assert.deepEqual(Object.keys(dict).sort(), referenceKeys, `${locale} key set`)
    for (const key of referenceKeys) {
      assert.equal(typeof dict[key], 'string', `${locale}.${key} must be a string`)
      assert.notEqual(dict[key], '', `${locale}.${key} must not be empty`)
      assert.deepEqual(placeholders(dict[key]), referencePlaceholders[key], `${locale}.${key} placeholders`)
    }
  }
})

test('plugin detail locale files exist for every DSH locale', async () => {
  for (const locale of SUPPORTED_LOCALES) {
    const raw = await readFile(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    assert.equal(typeof parsed.meta.title, 'string', `${locale} title`)
    assert.ok(parsed.meta.title.length > 0, `${locale} title must not be empty`)
    assert.equal(typeof parsed.meta.description, 'string', `${locale} description`)
    assert.ok(parsed.meta.description.length > 0, `${locale} description must not be empty`)
  }
})

test('DSH localized plugin metadata uses the active language with English fallback', () => {
  const row = {
    name: 'demo',
    installed: true,
    availability: 'profile',
    meta: { description: { en: 'English text', de: 'Deutscher Text', ja: '日本語の説明' } },
  }
  assert.equal(normalizeRemoteBundles([row], 'de')[0].description, 'Deutscher Text')
  assert.equal(normalizeRemoteBundles([row], 'ja')[0].description, '日本語の説明')
  assert.equal(normalizeRemoteBundles([row], 'fr')[0].description, 'English text')
})
