import net from 'node:net'
import { Duplex } from 'node:stream'

import type { RemoteChannel } from '../transport.js'

export const RELAY_CTRL_PREFIX = 'DRW_RELAY_CTRL '
export const RELAY_OK_LINE = 'DRW_RELAY_OK\n'
export const RELAY_LISTEN_PREFIX = 'DRW_RELAY_LISTENING '
export const RELAY_ERROR_PREFIX = 'DRW_RELAY_ERROR '

const FRAME_OPEN = 1
const FRAME_DATA = 2
const FRAME_CLOSE = 3
const HEADER_SIZE = 9
const MAX_FRAME_BYTES = 8 * 1024 * 1024
const DATA_CHUNK_BYTES = 64 * 1024

export function encodeRelayFrame(type: number, channelId: number, payload?: Buffer): Buffer {
  const length = payload?.length ?? 0
  const frame = Buffer.allocUnsafe(HEADER_SIZE + length)
  frame.writeUInt8(type, 0)
  frame.writeUInt32BE(channelId, 1)
  frame.writeUInt32BE(length, 5)
  if (payload !== undefined && length > 0) payload.copy(frame, HEADER_SIZE)
  return frame
}

export class MuxChannel extends Duplex {
  private closeSent = false
  private remoteEnded = false

  constructor(
    readonly channelId: number,
    private readonly controller: RelayController,
  ) {
    super()
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.controller.sendChannelData(this.channelId, chunk, callback)
  }

  override _read(): void {
    this.controller.resumeIfPaused(this)
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.sendClose()
    callback()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.sendClose()
    this.controller.forgetChannel(this.channelId)
    callback(error)
  }

  close(): void {
    if (!this.destroyed) this.destroy()
  }

  pushIncoming(payload: Buffer): void {
    if (this.destroyed) return
    const accepted = this.push(payload)
    if (!accepted) this.controller.pauseFor(this)
  }

  endFromRemote(): void {
    if (this.remoteEnded) return
    this.remoteEnded = true
    if (!this.destroyed) this.push(null)
    if (this.writableFinished) this.destroy()
  }

  private sendClose(): void {
    if (this.closeSent) return
    this.closeSent = true
    this.controller.sendChannelClose(this.channelId)
  }
}

export class RelayController {
  private buffer: Buffer = Buffer.alloc(0)
  private pausedChannel: MuxChannel | undefined
  private closed = false
  private readonly channels = new Map<number, MuxChannel>()

  constructor(
    private readonly socket: net.Socket,
    initial: Buffer,
    private readonly onConnect: (channel: RemoteChannel) => void,
  ) {
    if (initial.length > 0) this.buffer = initial
    socket.on('data', (chunk: Buffer) => this.onSocketData(chunk))
    socket.on('close', () => this.onSocketClosed())
    socket.on('error', () => this.onSocketClosed())
    if (this.buffer.length > 0) this.processFrames()
  }

  private onSocketData(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    this.processFrames()
  }

  private processFrames(): void {
    while (this.buffer.length >= HEADER_SIZE) {
      const type = this.buffer.readUInt8(0)
      const channelId = this.buffer.readUInt32BE(1)
      const length = this.buffer.readUInt32BE(5)
      if (length > MAX_FRAME_BYTES) {
        this.socket.destroy()
        return
      }
      if (this.buffer.length < HEADER_SIZE + length) return
      const payload = this.buffer.subarray(HEADER_SIZE, HEADER_SIZE + length)
      this.buffer = this.buffer.subarray(HEADER_SIZE + length)
      if (type === FRAME_OPEN) {
        if (this.channels.has(channelId)) continue
        const channel = new MuxChannel(channelId, this)
        this.channels.set(channelId, channel)
        try {
          this.onConnect(channel)
        } catch {
          channel.destroy()
        }
      } else if (type === FRAME_DATA) {
        this.channels.get(channelId)?.pushIncoming(Buffer.from(payload))
      } else if (type === FRAME_CLOSE) {
        this.channels.get(channelId)?.endFromRemote()
      }
    }
  }

  private onSocketClosed(): void {
    if (this.closed) return
    this.closed = true
    this.pausedChannel = undefined
    const channels = [...this.channels.values()]
    this.channels.clear()
    for (const channel of channels) {
      if (!channel.destroyed) channel.destroy()
    }
  }

  private writeRaw(data: Buffer): boolean {
    if (this.closed || this.socket.destroyed) return false
    return this.socket.write(data)
  }

  sendChannelData(channelId: number, chunk: Buffer, done: (error?: Error | null) => void): void {
    if (this.closed || this.socket.destroyed) {
      done(new Error('relay closed'))
      return
    }
    const source = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (source.length === 0) {
      done()
      return
    }
    let needsDrain = false
    for (let offset = 0; offset < source.length; offset += DATA_CHUNK_BYTES) {
      const part = source.subarray(offset, Math.min(source.length, offset + DATA_CHUNK_BYTES))
      if (!this.writeRaw(encodeRelayFrame(FRAME_DATA, channelId, part))) needsDrain = true
    }
    if (!needsDrain) {
      done()
      return
    }
    const onDrain = (): void => {
      cleanup()
      done()
    }
    const onClose = (): void => {
      cleanup()
      done(new Error('relay closed'))
    }
    const cleanup = (): void => {
      this.socket.removeListener('drain', onDrain)
      this.socket.removeListener('close', onClose)
    }
    this.socket.once('drain', onDrain)
    this.socket.once('close', onClose)
  }

  sendChannelClose(channelId: number): void {
    if (this.closed || this.socket.destroyed) return
    this.writeRaw(encodeRelayFrame(FRAME_CLOSE, channelId))
  }

  pauseFor(channel: MuxChannel): void {
    if (this.closed || this.pausedChannel !== undefined) return
    this.pausedChannel = channel
    this.socket.pause()
  }

  resumeIfPaused(channel: MuxChannel): void {
    if (this.pausedChannel !== channel) return
    this.pausedChannel = undefined
    if (!this.closed) this.socket.resume()
  }

  forgetChannel(channelId: number): void {
    const channel = this.channels.get(channelId)
    if (channel === undefined) return
    this.channels.delete(channelId)
    if (this.pausedChannel === channel) {
      this.pausedChannel = undefined
      if (!this.closed) this.socket.resume()
    }
  }

  close(): void {
    if (!this.closed) {
      try {
        this.socket.destroy()
      } catch {
        // ignore
      }
    }
    this.onSocketClosed()
  }
}

export interface OpenRelayOptions {
  attempts?: number
  retryDelayMs?: number
  timeoutMs?: number
}

/**
 * Connect to the in-distro relay helper (reachable on Windows loopback through WSL
 * localhost forwarding), perform the controller handshake and start muxing.
 */
export async function openRelayController(
  port: number,
  token: string,
  onConnect: (channel: RemoteChannel) => void,
  options: OpenRelayOptions = {},
): Promise<RelayController> {
  const attempts = options.attempts ?? 5
  const retryDelayMs = options.retryDelayMs ?? 200
  const timeoutMs = options.timeoutMs ?? 5000
  let lastError: Error | undefined
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const { socket, leftover } = await connectAndHandshake(port, token, timeoutMs)
      return new RelayController(socket, leftover, onConnect)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    }
  }
  throw lastError ?? new Error('relay handshake failed')
}

function connectAndHandshake(
  port: number,
  token: string,
  timeoutMs: number,
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    let buffer: Buffer = Buffer.alloc(0)
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      if (error !== undefined) {
        socket.destroy()
        reject(error)
      }
    }
    const onConnect = (): void => {
      try {
        socket.write(`${RELAY_CTRL_PREFIX}${token}\n`)
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    }
    const onData = (chunk: Buffer): void => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(0x0a)
      if (newline === -1) {
        if (buffer.length > 256) finish(new Error('relay handshake too long'))
        return
      }
      const line = buffer.subarray(0, newline).toString('utf8').trim()
      if (line !== 'DRW_RELAY_OK') {
        finish(new Error(`relay handshake rejected: ${line.slice(0, 80)}`))
        return
      }
      const leftover = Buffer.from(buffer.subarray(newline + 1))
      finish()
      resolve({ socket, leftover })
    }
    const onError = (error: Error): void => finish(error)
    const onClose = (): void => finish(new Error('relay connection closed during handshake'))
    const timer = setTimeout(() => finish(new Error('relay handshake timed out')), timeoutMs)
    timer.unref?.()
    socket.once('connect', onConnect)
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}
