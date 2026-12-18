import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { GUEST_MESSAGE_PREFIX, guestBridgeScript } from '../lib/shared/guestBridge.js'

class FakeFile {
  constructor(parts, name, options = {}) {
    this.name = name
    this.type = options.type ?? ''
    this.size = parts.reduce((total, part) => total + (part.size ?? part.byteLength ?? 0), 0)
    this.parts = parts
  }
}

function createSandbox(upload, payload) {
  const logs = []
  const listeners = []
  const sandbox = {
    console: { log: (...args) => logs.push(args.join(' ')) },
    Uint8Array,
    ArrayBuffer,
    Blob,
    File: FakeFile,
    DataTransfer: class {
      constructor() {
        this._files = []
        this.items = { add: (file) => this._files.push(file) }
      }
      get files() {
        return this._files
      }
    },
    Event: class {
      constructor(type, options = {}) {
        this.type = type
        this.bubbles = options.bubbles === true
      }
    },
    URL,
    URLSearchParams,
    atob,
    btoa,
    location: { href: 'http://127.0.0.1:4321/student/course', origin: 'http://127.0.0.1:4321' },
    fetch: () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              let offset = 0
              const push = () => {
                if (offset >= payload.length) {
                  controller.close()
                  return
                }
                const size = Math.min(100 * 1024, payload.length - offset)
                controller.enqueue(payload.subarray(offset, offset + size))
                offset += size
                setTimeout(push, 0)
              }
              push()
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/zip', 'content-length': String(payload.length) },
          },
        ),
      ),
    setTimeout,
    clearTimeout,
  }
  sandbox.window = sandbox
  sandbox.addEventListener = (type, fn, capture) => {
    listeners.push({ type, fn, capture })
  }
  vm.createContext(sandbox)
  vm.runInContext(guestBridgeScript(upload), sandbox)
  const click = (event) => listeners.find((item) => item.type === 'click').fn(event)
  const messages = () =>
    logs
      .filter((line) => line.startsWith(GUEST_MESSAGE_PREFIX))
      .map((line) => JSON.parse(line.slice(GUEST_MESSAGE_PREFIX.length)))
  return { sandbox, logs, click, messages }
}

function clickAnchor(click, href, { download = null } = {}) {
  const anchor = {
    href,
    hasAttribute: (name) => name === 'download' && download !== null,
    getAttribute: (name) => (name === 'download' ? download : null),
    closest: (selector) => (selector === 'a[href]' ? anchor : null),
  }
  const event = {
    target: { closest: (selector) => (selector === 'a[href]' ? anchor : null) },
    preventDefault() {
      this.prevented = true
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
  }
  click(event)
  return event
}

test('guest download bridge asks for a save slot first, then streams bounded chunks', async () => {
  const payload = Buffer.alloc(700 * 1024)
  for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251
  const { sandbox, click, messages } = createSandbox(false, payload)
  assert.equal(sandbox.__drwBridge.installed, true)

  const plain = clickAnchor(click, 'http://127.0.0.1:4321/other/page')
  assert.equal(plain.prevented, undefined)

  const event = clickAnchor(click, 'http://127.0.0.1:4321/sidebar/file?path=dir%2F%E6%8A%A5%E5%91%8A%202026.txt&download=1')
  assert.equal(event.prevented, true)
  const request = messages().find((message) => message.type === 'download-request')
  assert.equal(request.name, '报告 2026.txt')

  sandbox.__drwBridge.downloadCancel(request.id)
  assert.equal(sandbox.__drwBridge.downloadStart(request.id), false)

  const second = clickAnchor(click, 'http://127.0.0.1:4321/sidebar/file?path=dir%2F%E6%8A%A5%E5%91%8A%202026.txt&download=1')
  assert.equal(second.prevented, true)
  const request2 = messages().filter((message) => message.type === 'download-request').at(-1)
  assert.equal(sandbox.__drwBridge.downloadStart(request2.id), true)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const start = messages().find((message) => message.type === 'tx-start')
  assert.equal(start.id, request2.id)
  assert.equal(start.kind, 'download')
  assert.equal(start.name, '报告 2026.txt')
  assert.equal(start.mediaType, 'application/zip')
  assert.equal(start.size, payload.length)

  const chunks = []
  let pulls = 0
  for (;;) {
    const result = await sandbox.__drwBridge.pull(request2.id)
    pulls += 1
    if (result.data !== '') chunks.push(Buffer.from(result.data, 'base64'))
    if (result.done) break
  }
  assert.ok(pulls >= 2, 'payload is split into multiple chunks')
  assert.ok(chunks.every((chunk) => chunk.length <= 1024 * 1024))
  assert.deepEqual(Buffer.concat(chunks), payload)

  const input = { tagName: 'INPUT', type: 'file', disabled: false, hasAttribute: () => false }
  const upload = { target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} }
  click(upload)
  assert.equal(upload.prevented, undefined, 'native upload stays untouched when the upload bridge is disabled')
})

test('guest upload bridge turns picked files back into FileList changes with folder paths', async () => {
  const { sandbox, click, messages } = createSandbox(true, Buffer.alloc(0))
  const files = []
  const input = {
    tagName: 'INPUT',
    type: 'file',
    multiple: true,
    disabled: false,
    isConnected: true,
    files: null,
    hasAttribute: (name) => name === 'webkitdirectory',
    dispatchEvent(event) {
      this.lastEvent = event
    },
  }
  const event = {
    target: input,
    preventDefault() { this.prevented = true },
    stopPropagation() {},
    stopImmediatePropagation() {},
  }
  click(event)
  assert.equal(event.prevented, true)
  const pick = messages().find((message) => message.type === 'pick')
  assert.equal(pick.multiple, true)
  assert.equal(pick.directory, true)

  assert.equal(
    sandbox.__drwBridge.pickBegin(pick.id, [
      { name: '文件 一.txt', type: 'text/plain', size: 11, relativePath: 'course/sub/文件 一.txt' },
    ]),
    true,
  )
  assert.equal(sandbox.__drwBridge.pickChunk(pick.id, 0, Buffer.from('hello ').toString('base64')), true)
  assert.equal(sandbox.__drwBridge.pickChunk(pick.id, 0, Buffer.from('world').toString('base64')), true)
  assert.equal(sandbox.__drwBridge.pickDone(pick.id), true)
  files.push(...input.files)
  assert.equal(input.lastEvent.type, 'change')
  assert.equal(files.length, 1)
  assert.equal(files[0].name, '文件 一.txt')
  assert.equal(files[0].type, 'text/plain')
  assert.equal(files[0].size, 11)
  assert.equal(files[0].webkitRelativePath, 'course/sub/文件 一.txt')
  assert.equal(files[0].parts[0].size, 11)
})
