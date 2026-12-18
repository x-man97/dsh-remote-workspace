import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalFilePicker, mimeTypeForName } from '../lib/host/local-pick.js'

const t = (key, params) => key + (params === undefined ? '' : ` ${JSON.stringify(params)}`)

test('mimeTypeForName maps common upload extensions and falls back to octet-stream', () => {
  assert.equal(mimeTypeForName('photo.PNG'), 'image/png')
  assert.equal(mimeTypeForName('config.json'), 'application/json')
  assert.equal(mimeTypeForName('archive.tar.gz'), 'application/gzip')
  assert.equal(mimeTypeForName('unknown.xyz'), 'application/octet-stream')
})

test('LocalFilePicker readChunk streams a picked file in chunks and expires cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drw-local-pick-'))
  const file = join(dir, 'sample.txt')
  const content = Buffer.from('0123456789abcdef')
  await writeFile(file, content)
  const picker = new LocalFilePicker()
  try {
    picker.sessions.set('pick-1', {
      files: [{ path: file, info: { name: 'sample.txt', type: 'text/plain', size: content.length } }],
      timer: setTimeout(() => {}, 60000),
    })
    let offset = 0
    let output = ''
    for (;;) {
      const chunk = await picker.readChunk('pick-1', 0, offset, 5, t)
      output += Buffer.from(chunk.data, 'base64').toString('utf8')
      offset = chunk.nextOffset
      if (chunk.eof) break
    }
    assert.equal(output, '0123456789abcdef')
    assert.equal(offset, content.length)
    await assert.rejects(() => picker.readChunk('missing', 0, 0, 5, t), /error\.pickNotFound/)
  } finally {
    picker.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
