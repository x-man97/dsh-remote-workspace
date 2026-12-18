import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalDownloadService, sanitizeDownloadName } from '../lib/host/local-download.js'
import { LocalFilePicker } from '../lib/host/local-pick.js'
import { registerRoutes } from '../lib/host/routes.js'
import { ROUTE_PREFIX } from '../lib/shared/types.js'

const t = (key, params) => key + (params === undefined ? '' : ` ${JSON.stringify(params)}`)

function fakeDialog(choose) {
  const requests = []
  return {
    requests,
    async chooseSavePath(request, translator) {
      requests.push({ ...request, locale: translator.locale })
      return choose(request)
    },
  }
}

test('sanitizeDownloadName keeps Chinese and spaces but strips Windows forbidden characters', () => {
  assert.equal(sanitizeDownloadName('报告 2026 final.pdf'), '报告 2026 final.pdf')
  assert.equal(sanitizeDownloadName('a/b\\c:d*e?f"g<h>i|j.txt'), 'a_b_c_d_e_f_g_h_i_j.txt')
  assert.equal(sanitizeDownloadName('CON.txt'), '_CON.txt')
  assert.equal(sanitizeDownloadName('   ...  '), 'download')
})

test('LocalDownloadService streams chunks to the chosen path and replaces existing files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drw-local-download-'))
  const target = join(dir, '中文 文件名.bin')
  await writeFile(target, 'old')
  const dialog = fakeDialog(() => target)
  const service = new LocalDownloadService(dialog)
  try {
    const started = await service.begin('中文 文件名.bin', t)
    assert.equal(started.cancelled, false)
    assert.equal(started.path, target)
    assert.equal(dialog.requests[0].name, '中文 文件名.bin')
    const chunks = [Buffer.from('hello '), Buffer.from('世界 '), Buffer.from('!')]
    let bytes = 0
    for (const chunk of chunks) {
      const result = await service.append(started.downloadId, chunk, t)
      bytes = result.bytes
    }
    assert.equal(bytes, Buffer.byteLength('hello 世界 !'))
    const finished = await service.finish(started.downloadId, t)
    assert.equal(finished.path, target)
    assert.equal(finished.bytes, bytes)
    assert.equal(await readFile(target, 'utf8'), 'hello 世界 !')
    assert.deepEqual(await readdir(dir), ['中文 文件名.bin'])
  } finally {
    service.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('LocalDownloadService cancel does not create a file and abort removes partial temp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drw-local-download-cancel-'))
  const service = new LocalDownloadService(fakeDialog(() => null))
  try {
    const cancelled = await service.begin('cancelled.txt', t)
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.downloadId, undefined)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    service.dispose()
  }

  const target = join(dir, 'partial.bin')
  const abortService = new LocalDownloadService(fakeDialog(() => target))
  try {
    const started = await abortService.begin('partial.bin', t)
    await abortService.append(started.downloadId, Buffer.from('partial'), t)
    assert.equal(await abortService.abort(started.downloadId), true)
    assert.equal(await abortService.abort(started.downloadId), false)
    assert.deepEqual(await readdir(dir), [])
    await assert.rejects(() => abortService.append(started.downloadId, Buffer.from('x'), t), /error\.downloadNotFound/)
  } finally {
    abortService.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('LocalDownloadService streams multi-megabyte content without retaining chunks in memory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drw-local-download-large-'))
  const target = join(dir, 'large.bin')
  const service = new LocalDownloadService(fakeDialog(() => target))
  try {
    const started = await service.begin('large.bin', t)
    const chunk = Buffer.alloc(64 * 1024)
    for (let index = 0; index < 64; index += 1) {
      chunk.fill(index % 251)
      await service.append(started.downloadId, chunk, t)
    }
    const finished = await service.finish(started.downloadId, t)
    assert.equal(finished.bytes, 64 * 64 * 1024)
    const written = await readFile(target)
    assert.equal(written.length, 64 * 64 * 1024)
    assert.equal(written[0], 0)
    assert.equal(written[64 * 1024], 1)
    assert.equal(written[written.length - 1], 63)
  } finally {
    service.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('remote download routes bridge begin/append/finish with base64 chunks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drw-local-download-route-'))
  const target = join(dir, 'route 文件.txt')
  const picker = new LocalFilePicker()
  const downloader = new LocalDownloadService(fakeDialog(() => target))
  const routes = registerRoutes({}, picker, downloader)
  const call = async (path, body) => {
    const route = routes.find((item) => item.path === `${ROUTE_PREFIX}${path}`)
    assert.ok(route, `route ${path}`)
    const response = await route.fetch(
      new Request(`http://127.0.0.1${ROUTE_PREFIX}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-drw-locale': 'zh' },
        body: JSON.stringify(body),
      }),
    )
    return response.json()
  }
  try {
    const begin = await call('/remote-bridge/download/begin', { name: 'route 文件.txt' })
    assert.equal(begin.ok, true)
    assert.equal(begin.value.cancelled, false)
    const downloadId = begin.value.downloadId
    const payload = Buffer.from('first-').toString('base64')
    const append = await call('/remote-bridge/download/append', { downloadId, data: payload })
    assert.equal(append.ok, true)
    assert.equal(append.value.bytes, 6)
    await call('/remote-bridge/download/append', { downloadId, data: Buffer.from('second').toString('base64') })
    const finish = await call('/remote-bridge/download/finish', { downloadId })
    assert.equal(finish.ok, true)
    assert.equal(finish.value.path, target)
    assert.equal(await readFile(target, 'utf8'), 'first-second')
  } finally {
    picker.dispose()
    downloader.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('LocalFilePicker folder selection preserves relative paths for folder upload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drw-local-pick-dir-'))
  const nested = join(dir, 'course')
  await writeFile(join(dir, 'placeholder'), '')
  await import('node:fs/promises').then(({ mkdir }) => mkdir(join(nested, 'sub'), { recursive: true }))
  await writeFile(join(nested, 'sub', '文件 一.txt'), 'folder-bytes')
  const picker = new LocalFilePicker()
  try {
    picker.runDialog = async () => [nested]
    const picked = await picker.pick({ prompt: '选择文件夹', multiple: true, directory: true }, t)
    assert.equal(picked.cancelled, false)
    assert.equal(picked.files.length, 1)
    assert.equal(picked.files[0].name, '文件 一.txt')
    assert.equal(picked.files[0].relativePath, 'course/sub/文件 一.txt')
    assert.equal(picked.files[0].type, 'text/plain')
  } finally {
    picker.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
