import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Duplex } from 'node:stream'

import type { RemoteChannel } from '../transport.js'

/** Running inside the container via `docker exec -i <container> node -e <script>`. */
export const DOCKER_RELAY_SCRIPT = `'use strict'
var net = require('net')
var MAX_FRAME = 65536
var INITIAL_CREDIT = 262144
var T_READY = 0, T_OPEN = 1, T_OPENED = 2, T_OPEN_ERROR = 3, T_DATA = 4, T_CLOSE = 5, T_WINDOW = 6
var channels = new Map()
var targetHost = process.env.DRW_RELAY_HOST || '127.0.0.1'
function encode(type, id, payload) {
  var len = payload ? payload.length : 0
  var buf = Buffer.allocUnsafe(9 + len)
  buf.writeUInt8(type, 0)
  buf.writeUInt32BE(id >>> 0, 1)
  buf.writeUInt32BE(len, 5)
  if (len > 0) payload.copy(buf, 9)
  return buf
}
function send(type, id, payload) {
  try { process.stdout.write(encode(type, id, payload)) } catch (e) { process.exit(1) }
}
function sendWindow(id, n) {
  var p = Buffer.allocUnsafe(4)
  p.writeUInt32BE(n >>> 0, 0)
  send(T_WINDOW, id, p)
}
function closeChannel(id, notify) {
  var ch = channels.get(id)
  if (!ch) return
  ch.closed = true
  channels.delete(id)
  try { ch.socket.destroy() } catch (e) {}
  if (notify) send(T_CLOSE, id, null)
}
function pump(ch) {
  if (ch.closed) return
  while (ch.credit > 0 && ch.queue.length > 0) {
    var buf = ch.queue[0]
    var n = Math.min(buf.length, ch.credit, MAX_FRAME)
    var part = n === buf.length ? buf : buf.subarray(0, n)
    if (n === buf.length) ch.queue.shift()
    else ch.queue[0] = buf.subarray(n)
    ch.credit -= n
    send(T_DATA, ch.id, part)
  }
  if (ch.queue.length === 0 && ch.sourceEnded) {
    closeChannel(ch.id, true)
    return
  }
  if (ch.queue.length === 0 && ch.paused && !ch.closed) {
    ch.paused = false
    ch.socket.resume()
  }
}
function openChannel(id, port) {
  if (!(port >= 1 && port <= 65535) || channels.has(id)) {
    send(T_OPEN_ERROR, id, Buffer.from('INVALID_OPEN'))
    return
  }
  var socket = net.connect({ host: targetHost, port: port })
  var ch = { id: id, socket: socket, credit: INITIAL_CREDIT, queue: [], paused: false, opened: false, sourceEnded: false, closed: false }
  channels.set(id, ch)
  socket.setNoDelay(true)
  socket.setTimeout(12000)
  socket.on('timeout', function () {
    if (ch.closed) return
    if (!ch.opened) send(T_OPEN_ERROR, id, Buffer.from('ETIMEDOUT'))
    closeChannel(id, ch.opened)
  })
  socket.on('connect', function () {
    if (ch.closed) return
    ch.opened = true
    socket.setTimeout(0)
    send(T_OPENED, id, null)
  })
  socket.on('data', function (chunk) {
    if (ch.closed) return
    ch.queue.push(chunk)
    pump(ch)
    if (ch.queue.length > 0 && !ch.paused && !ch.closed) {
      ch.paused = true
      socket.pause()
    }
  })
  socket.on('end', function () {
    if (ch.closed) return
    ch.sourceEnded = true
    pump(ch)
  })
  socket.on('error', function (err) {
    if (ch.closed) return
    if (!ch.opened) send(T_OPEN_ERROR, id, Buffer.from(String((err && err.code) || 'CONNECT_FAILED')))
    closeChannel(id, ch.opened)
  })
  socket.on('close', function () {
    if (ch.closed) return
    ch.sourceEnded = true
    pump(ch)
  })
}
function handleFrame(type, id, payload) {
  if (type === T_OPEN) {
    var port = payload.length >= 2 ? payload.readUInt16BE(0) : 0
    openChannel(id, port)
    return
  }
  if (type === T_WINDOW) {
    var ch = channels.get(id)
    if (!ch || ch.closed || payload.length < 4) return
    ch.credit += payload.readUInt32BE(0)
    pump(ch)
    return
  }
  if (type === T_DATA) {
    var ch2 = channels.get(id)
    if (!ch2 || ch2.closed) return
    var len = payload.length
    ch2.socket.write(payload, function () {
      if (!ch2.closed) sendWindow(id, len)
    })
    return
  }
  if (type === T_CLOSE) {
    closeChannel(id, false)
    return
  }
}
var inbound = Buffer.alloc(0)
process.stdin.on('data', function (chunk) {
  inbound = inbound.length === 0 ? chunk : Buffer.concat([inbound, chunk])
  for (;;) {
    if (inbound.length < 9) break
    var type = inbound.readUInt8(0)
    var id = inbound.readUInt32BE(1)
    var len = inbound.readUInt32BE(5)
    if (len > MAX_FRAME) { process.exit(2) }
    if (inbound.length < 9 + len) break
    var payload = inbound.subarray(9, 9 + len)
    inbound = inbound.subarray(9 + len)
    handleFrame(type, id, payload)
  }
})
process.stdin.on('end', function () {
  channels.forEach(function (ch, id) { closeChannel(id, false) })
  process.exit(0)
})
process.stdin.on('error', function () { process.exit(0) })
process.stdout.on('error', function () { process.exit(0) })
send(T_READY, 0, null)
`

const READY = 0
const OPEN = 1
const OPENED = 2
const OPEN_ERROR = 3
const DATA = 4
const CLOSE = 5
const WINDOW = 6
const MAX_FRAME = 65536
const INITIAL_CREDIT = 262144
const HEADER_SIZE = 9
const READY_TIMEOUT_MS = 12000

type WriteCallback = (error?: Error | null) => void

interface PendingWrite {
  data: Buffer
  offset: number
  callback: WriteCallback
}

/** Per-channel duplex used by Tunnel; credits bound buffered bytes in both directions. */
class MuxChannel extends Duplex implements RemoteChannel {
  credit = INITIAL_CREDIT
  private pendingWrite: PendingWrite | undefined
  private heldWindow = 0
  private remoteClosed = false

  constructor(
    private readonly mux: DockerExecMux,
    readonly channelId: number,
    readonly targetPort: number,
  ) {
    super()
  }

  override _read(): void {
    this.flushWindow()
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: WriteCallback): void {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    this.pendingWrite = { data, offset: 0, callback }
    this.pump()
  }

  override _final(callback: (error?: Error | null) => void): void {
    callback()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const pending = this.pendingWrite
    this.pendingWrite = undefined
    if (pending !== undefined) pending.callback(error ?? new Error('relay channel closed'))
    this.mux.channelDestroyed(this, !this.remoteClosed)
    callback(error)
  }

  /** RemoteChannel contract used by Tunnel. */
  close(): void {
    this.destroy()
  }

  pump(): void {
    if (this.destroyed) return
    const pending = this.pendingWrite
    if (pending === undefined) return
    while (pending.offset < pending.data.length && this.credit > 0) {
      const size = Math.min(pending.data.length - pending.offset, this.credit, MAX_FRAME)
      const part = pending.data.subarray(pending.offset, pending.offset + size)
      this.credit -= size
      pending.offset += size
      this.mux.sendFrame(DATA, this.channelId, part)
    }
    if (pending.offset >= pending.data.length) {
      this.pendingWrite = undefined
      pending.callback()
    }
  }

  onWindow(delta: number): void {
    this.credit += delta
    this.pump()
  }

  onRemoteData(payload: Buffer): void {
    if (this.remoteClosed || this.destroyed) return
    this.heldWindow += payload.length
    if (this.push(payload)) this.flushWindow()
  }

  onRemoteClose(): void {
    if (this.remoteClosed) return
    this.remoteClosed = true
    this.push(null)
  }

  private flushWindow(): void {
    if (this.heldWindow <= 0 || this.destroyed) return
    const delta = this.heldWindow
    this.heldWindow = 0
    this.mux.sendWindow(this.channelId, delta)
  }
}

interface PendingOpen {
  resolve: (channel: RemoteChannel) => void
  reject: (error: Error) => void
}

export interface DockerExecMuxOptions {
  /** Returns recent stderr from the spawned `docker exec` process for diagnostics. */
  stderrText?: () => string
  readyTimeoutMs?: number
}

/** Multiplexes local TCP connections over the single stdio pipe of a container-side relay. */
export class DockerExecMux {
  private readonly channels = new Map<number, MuxChannel>()
  private readonly pending = new Map<number, PendingOpen>()
  private readonly ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (error: Error) => void
  private readySettled = false
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private nextId = 1
  private closed = false

  constructor(
    private readonly stream: Duplex,
    private readonly options: DockerExecMuxOptions = {},
  ) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    stream.on('data', (chunk: Buffer | string) => {
      this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    stream.on('error', (error: Error) => {
      this.fail(error)
    })
    stream.on('end', () => {
      this.fail(new Error(this.stderrDetail() ?? 'docker exec relay ended unexpectedly'))
    })
    stream.on('close', () => {
      this.fail(new Error(this.stderrDetail() ?? 'docker exec relay closed unexpectedly'))
    })
  }

  static async start(stream: Duplex, options: DockerExecMuxOptions = {}): Promise<DockerExecMux> {
    const mux = new DockerExecMux(stream, options)
    const timeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        mux.ready,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(options.stderrText?.() ?? 'docker exec relay did not become ready in time'))
          }, timeoutMs)
        }),
      ])
    } catch (error) {
      mux.close()
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    return mux
  }

  openChannel(targetPort: number): Promise<RemoteChannel> {
    if (this.closed) return Promise.reject(new Error('docker exec relay is closed'))
    return new Promise<RemoteChannel>((resolve, reject) => {
      const id = this.nextId
      this.nextId += 1
      if (this.nextId > 0xffffffff) this.nextId = 1
      this.pending.set(id, { resolve, reject })
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(targetPort, 0)
      this.sendFrame(OPEN, id, payload)
    })
  }

  sendWindow(channelId: number, bytes: number): void {
    if (bytes <= 0) return
    const payload = Buffer.alloc(4)
    payload.writeUInt32BE(bytes >>> 0, 0)
    this.sendFrame(WINDOW, channelId, payload)
  }

  sendFrame(type: number, channelId: number, payload: Buffer | null): void {
    if (this.closed || this.stream.destroyed) return
    const length = payload === null ? 0 : payload.length
    const frame = Buffer.allocUnsafe(HEADER_SIZE + length)
    frame.writeUInt8(type, 0)
    frame.writeUInt32BE(channelId >>> 0, 1)
    frame.writeUInt32BE(length, 5)
    if (payload !== null && length > 0) payload.copy(frame, HEADER_SIZE)
    try {
      this.stream.write(frame)
    } catch {
      this.fail(new Error('failed to write to docker exec relay'))
    }
  }

  channelDestroyed(channel: MuxChannel, notifyPeer: boolean): void {
    this.channels.delete(channel.channelId)
    if (notifyPeer) this.sendFrame(CLOSE, channel.channelId, null)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readySettled = true
    const error = new Error('docker exec relay closed')
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    for (const channel of this.channels.values()) channel.destroy()
    this.channels.clear()
    try {
      this.stream.destroy()
    } catch {
      // ignore
    }
  }

  private stderrDetail(): string | undefined {
    const detail = this.options.stderrText?.().trim() ?? ''
    return detail === '' ? undefined : detail.slice(-800)
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.closed = true
    if (!this.readySettled) {
      this.readySettled = true
      this.rejectReady(error)
    }
    const detail = this.options.stderrText?.().trim() ?? ''
    const finalError = detail !== '' && !error.message.includes(detail.slice(-120))
      ? new Error(`${error.message}: ${detail.slice(-800)}`)
      : error
    for (const pending of this.pending.values()) pending.reject(finalError)
    this.pending.clear()
    for (const channel of this.channels.values()) channel.destroy(finalError)
    this.channels.clear()
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.buffer.length < HEADER_SIZE) break
      const type = this.buffer.readUInt8(0)
      const id = this.buffer.readUInt32BE(1)
      const length = this.buffer.readUInt32BE(5)
      if (length > MAX_FRAME) {
        this.fail(new Error('invalid frame from docker exec relay'))
        return
      }
      if (this.buffer.length < HEADER_SIZE + length) break
      const payload = this.buffer.subarray(HEADER_SIZE, HEADER_SIZE + length)
      this.buffer = this.buffer.subarray(HEADER_SIZE + length)
      this.handleFrame(type, id, payload)
    }
  }

  private handleFrame(type: number, id: number, payload: Buffer): void {
    if (type === READY) {
      if (!this.readySettled) {
        this.readySettled = true
        this.resolveReady()
      }
      return
    }
    if (type === OPENED) {
      const pending = this.pending.get(id)
      if (pending === undefined) return
      this.pending.delete(id)
      // targetPort is only advisory here; the helper already validated it from OPEN.
      const channel = new MuxChannel(this, id, 0)
      this.channels.set(id, channel)
      pending.resolve(channel)
      return
    }
    if (type === OPEN_ERROR) {
      const pending = this.pending.get(id)
      if (pending === undefined) return
      this.pending.delete(id)
      pending.reject(new Error(`container target unavailable: ${payload.toString('utf8') || 'CONNECT_FAILED'}`))
      return
    }
    if (type === DATA) {
      this.channels.get(id)?.onRemoteData(payload)
      return
    }
    if (type === CLOSE) {
      const channel = this.channels.get(id)
      if (channel !== undefined) {
        this.channels.delete(id)
        channel.onRemoteClose()
      }
      return
    }
    if (type === WINDOW) {
      if (payload.length < 4) return
      this.channels.get(id)?.onWindow(payload.readUInt32BE(0))
    }
  }
}

/** Child process pipes presented as one Duplex stream (stdout readable, stdin writable). */
export class SpawnedDockerChannel extends Duplex implements RemoteChannel {
  private readonly child: ChildProcessWithoutNullStreams
  private stderr = ''

  constructor(container: string, nodePath: string, targetHost = '127.0.0.1') {
    super()
    this.child = spawn(
      'docker',
      ['exec', '-i', '-e', `DRW_RELAY_HOST=${targetHost}`, container, nodePath, '-e', DOCKER_RELAY_SCRIPT],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) this.child.stdout.pause()
    })
    this.child.stdout.on('end', () => {
      this.push(null)
    })
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-2000)
    })
    this.child.stdin.on('error', () => {
      // The relay may exit before all local sockets close; errors surface via 'close'.
    })
    this.child.on('error', (error) => {
      this.destroy(error)
    })
    this.child.on('close', (code, signal) => {
      if (this.destroyed) return
      if (code !== 0 && code !== null) {
        const detail = this.stderr.trim()
        this.destroy(new Error(`docker exec exited with code ${code}${detail === '' ? '' : `: ${detail.slice(-800)}`}`))
      } else {
        this.push(null)
      }
    })
  }

  stderrText(): string {
    return this.stderr
  }

  override _read(): void {
    this.child.stdout.resume()
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: WriteCallback): void {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    const stdin = this.child.stdin
    if (stdin.destroyed || !stdin.writable) {
      callback(new Error('docker exec stdin is closed'))
      return
    }
    if (stdin.write(data)) callback()
    else stdin.once('drain', callback)
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.child.stdin.end()
    } catch {
      // ignore
    }
    callback()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.child.exitCode === null && !this.child.killed) {
      try {
        this.child.kill()
      } catch {
        // ignore
      }
    }
    try {
      this.child.stdin.destroy()
    } catch {
      // ignore
    }
    callback(error)
  }

  close(): void {
    this.destroy()
  }
}

export interface LocalDockerRelay {
  mux: DockerExecMux
  stream: SpawnedDockerChannel
}

/** Start the container-side relay using the local `docker` CLI (no shell). */
export async function startLocalDockerRelay(
  container: string,
  nodePath: string,
  targetHost = '127.0.0.1',
  options: { readyTimeoutMs?: number } = {},
): Promise<LocalDockerRelay> {
  const stream = new SpawnedDockerChannel(container, nodePath, targetHost)
  try {
    const mux = await DockerExecMux.start(stream, {
      stderrText: () => stream.stderrText(),
      ...(options.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: options.readyTimeoutMs }),
    })
    return { mux, stream }
  } catch (error) {
    stream.destroy()
    throw error
  }
}
