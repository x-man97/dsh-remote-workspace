import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { Document, YAMLSeq, isMap, isSeq, parseDocument, stringify } from 'yaml'

import type { ConfigEntryPreview, ConflictPolicy } from '../../shared/types.js'
import type { Translator } from '../i18n.js'
import type { RemotePaths } from '../runtime/manager.js'
import type { SshTransport } from '../ssh/transport.js'

export class JsExpr {
  constructor(readonly source: string) {}
}

/** Preserve DSH's `!!js` expression tags while reading and writing profile patches. */
const jsTag = {
  identify: (value: unknown): boolean => value instanceof JsExpr,
  tag: 'tag:yaml.org,2002:js',
  resolve: (source: string): JsExpr => new JsExpr(source),
  stringify: (item: { value: unknown }): string => String((item.value as JsExpr).source),
}

// yaml's tag typings don't model custom scalar tags well; runtime behavior is validated by tests.
const YAML_OPTIONS: any = { customTags: [jsTag] }

function entryNameOf(item: unknown): string | undefined {
  if (!isMap(item)) return undefined
  const name = item.get('name')
  return typeof name === 'string' ? name : undefined
}

function entryKeyOf(item: unknown): string {
  if (!isMap(item)) return ''
  const name = item.get('name')
  const id = item.get('id')
  if (typeof id === 'string' && id !== '') return `${String(name ?? '')}#${id}`
  return String(name ?? '')
}

/** Collect local profile patch rows that belong to one plugin package. */
export function readLocalPatchEntries(patchPath: string, packageName: string): ConfigEntryPreview[] {
  if (!existsSync(patchPath)) return []
  let text: string
  try {
    text = readFileSync(patchPath, 'utf8')
  } catch {
    return []
  }
  const doc = parseDocument(text, YAML_OPTIONS)
  if (!isSeq(doc.contents)) return []
  const entries: ConfigEntryPreview[] = []
  for (const item of doc.contents.items) {
    if (entryNameOf(item) !== packageName) continue
    let rendered: string
    try {
      rendered = stringify(item.toJS(doc), YAML_OPTIONS as any).trimEnd()
    } catch {
      rendered = ''
    }
    entries.push({ key: entryKeyOf(item), yaml: rendered })
  }
  return entries
}

function sequenceOf(doc: Document): YAMLSeq {
  if (isSeq(doc.contents)) return doc.contents
  const seq = new YAMLSeq()
  doc.contents = seq
  return seq
}

export interface ConfigSyncResult {
  changed: boolean
  added: number
  skippedConflict: number
  backupPath?: string
}

/**
 * Merge plugin-owned patch entries from local into the remote managed profile.
 * Default policy keepRemote never overwrites existing remote rows for the package.
 */
export async function syncConfigToRemote(
  transport: SshTransport,
  paths: RemotePaths,
  packageName: string,
  localEntries: ConfigEntryPreview[],
  policy: ConflictPolicy,
  backupDir: string,
  log: (line: string) => void,
  t: Translator,
): Promise<ConfigSyncResult> {
  if (localEntries.length === 0) return { changed: false, added: 0, skippedConflict: 0 }
  const sftp = await transport.sftp()
  const remotePatch = posix.join(paths.profileDir, 'cordis.patch.yml')
  let remoteText = ''
  let remoteExists = false
  try {
    remoteText = (await sftp.readFile(remotePatch)).toString('utf8')
    remoteExists = true
  } catch {
    remoteExists = false
  }
  const doc = parseDocument(remoteExists && remoteText.trim() !== '' ? remoteText : '[]\n', YAML_OPTIONS)
  if (doc.errors.length > 0) throw new Error(t('config.error.remoteParse', { message: doc.errors[0]?.message ?? '' }))
  const seq = sequenceOf(doc)
  const existing = seq.items.filter((item) => entryNameOf(item) === packageName).length
  if (existing > 0 && policy === 'keepRemote') {
    log(t('config.log.keepRemote', { name: packageName, count: existing }))
    return { changed: false, added: 0, skippedConflict: existing }
  }

  let backupPath: string | undefined
  if (remoteExists) {
    await mkdirp(sftp, backupDir, t)
    backupPath = posix.join(backupDir, 'cordis.patch.yml')
    await sftp.writeFile(backupPath, remoteText, 0o600)
  }

  let added = 0
  for (const entry of localEntries) {
    const localDoc = parseDocument(entry.yaml, YAML_OPTIONS)
    if (localDoc.errors.length > 0 || localDoc.contents === null) {
      throw new Error(t('config.error.localParse', { key: entry.key, message: localDoc.errors[0]?.message ?? '' }))
    }
    seq.items.push(localDoc.contents as never)
    added += 1
  }

  let nextText: string
  try {
    nextText = doc.toString()
  } catch (error) {
    throw new Error(t('config.error.serialize', { message: error instanceof Error ? error.message : String(error) }))
  }
  const validate = parseDocument(nextText, YAML_OPTIONS)
  if (validate.errors.length > 0) {
    throw new Error(t('config.error.validate', { message: validate.errors[0]?.message ?? '' }))
  }

  const tmp = posix.join(paths.profileDir, `.cordis.patch.yml.drw-${process.pid}-${Date.now()}.tmp`)
  await sftp.writeFile(tmp, nextText, 0o600)
  try {
    await replaceRemote(sftp, tmp, remotePatch)
  } catch (error) {
    try {
      await sftp.unlink(tmp)
    } catch {
      // ignore
    }
    throw error
  }
  log(
    t('config.log.written', {
      count: added,
      name: packageName,
      suffix: existing > 0 ? t('config.log.writtenOverwrite') : '',
    }),
  )
  return { changed: true, added, skippedConflict: 0, ...(backupPath === undefined ? {} : { backupPath }) }
}

/** OpenSSH SFTP rename refuses to overwrite; try posix rename, then unlink + rename. */
export async function replaceRemote(
  sftp: Awaited<ReturnType<SshTransport['sftp']>>,
  tmp: string,
  target: string,
): Promise<void> {
  try {
    await sftp.rename(tmp, target)
    return
  } catch {
    // fall through
  }
  const existing = await sftp.stat(target).catch(() => undefined)
  if (existing !== undefined) {
    await sftp.unlink(target).catch(() => undefined)
    await sftp.rename(tmp, target)
    return
  }
  await sftp.rename(tmp, target)
}

export async function mkdirp(sftp: Awaited<ReturnType<SshTransport['sftp']>>, dir: string, t: Translator): Promise<void> {
  const parts = dir.split('/').filter((part) => part !== '')
  let current = dir.startsWith('/') ? '' : '.'
  for (const part of parts) {
    current = `${current}/${part}`
    try {
      await sftp.mkdir(current)
    } catch {
      // exists or inaccessible; stat decides
      const stat = await sftp.stat(current).catch(() => undefined)
      if (stat === undefined || !stat.isDirectory) throw new Error(t('config.error.remoteDir', { path: current }))
    }
  }
}
