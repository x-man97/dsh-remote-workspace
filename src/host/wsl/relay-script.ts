/**
 * In-distro relay helper (run with the managed/system Node inside WSL).
 * It listens on 127.0.0.1:<port> and multiplexes local client connections over a single
 * controller TCP connection that the Windows host opens through WSL localhost forwarding.
 * This gives the WSL transport `forwardIn` semantics without needing WSL -> Windows networking.
 */
export const WSL_RELAY_SCRIPT = `'use strict'
var net = require('net')
var CTRL_PREFIX = 'DRW_RELAY_CTRL '
var OK_LINE = 'DRW_RELAY_OK\\n'
var LISTEN_PREFIX = 'DRW_RELAY_LISTENING '
var ERROR_PREFIX = 'DRW_RELAY_ERROR '
var FRAME_OPEN = 1
var FRAME_DATA = 2
var FRAME_CLOSE = 3
var HEADER_SIZE = 9
var MAX_FRAME = 8 * 1024 * 1024

function argValue(name) {
  var idx = process.argv.indexOf(name)
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1]
  return ''
}

var port = parseInt(argValue('--port'), 10)
if (!(port >= 0)) port = 0
var expectedToken = argValue('--token')

function encodeFrame(type, id, payload) {
  var len = payload ? payload.length : 0
  var buf = Buffer.allocUnsafe(HEADER_SIZE + len)
  buf.writeUInt8(type, 0)
  buf.writeUInt32BE(id, 1)
  buf.writeUInt32BE(len, 5)
  if (len > 0) payload.copy(buf, HEADER_SIZE)
  return buf
}

var controller = null
var nextChannelId = 1
var clients = new Map()
var pausedClients = new Set()
var server

function sendToController(frame) {
  if (!controller || controller.destroyed) return false
  return controller.write(frame)
}

function attachClient(socket, initial) {
  socket.setNoDelay(true)
  if (!controller) {
    socket.destroy()
    return
  }
  var id = nextChannelId
  nextChannelId += 1
  var client = { id: id, socket: socket }
  clients.set(id, client)
  sendToController(encodeFrame(FRAME_OPEN, id, null))
  if (initial && initial.length > 0) {
    if (!sendToController(encodeFrame(FRAME_DATA, id, initial))) {
      pausedClients.add(client)
      socket.pause()
    }
  }
  socket.on('data', function (chunk) {
    if (!controller) {
      socket.destroy()
      return
    }
    if (!sendToController(encodeFrame(FRAME_DATA, id, chunk))) {
      pausedClients.add(client)
      socket.pause()
    }
  })
  socket.on('error', function () { socket.destroy() })
  socket.on('close', function () {
    if (clients.get(id) === client) {
      clients.delete(id)
      pausedClients.delete(client)
      sendToController(encodeFrame(FRAME_CLOSE, id, null))
    }
  })
}

function onControllerGone(sock) {
  if (controller !== sock) return
  controller = null
  clients.forEach(function (client) {
    try { client.socket.destroy() } catch (e) {}
  })
  clients.clear()
  pausedClients.clear()
  try { server.close() } catch (e) {}
  process.exit(0)
}

function attachController(socket, rest) {
  if (controller) {
    try { controller.destroy() } catch (e) {}
  }
  controller = socket
  socket.setNoDelay(true)
  socket.write(OK_LINE)
  var buf = rest && rest.length > 0 ? Buffer.from(rest) : Buffer.alloc(0)
  function processFrames() {
    while (buf.length >= HEADER_SIZE) {
      var type = buf.readUInt8(0)
      var id = buf.readUInt32BE(1)
      var len = buf.readUInt32BE(5)
      if (len > MAX_FRAME) {
        socket.destroy()
        return
      }
      if (buf.length < HEADER_SIZE + len) return
      var payload = buf.subarray(HEADER_SIZE, HEADER_SIZE + len)
      buf = buf.subarray(HEADER_SIZE + len)
      if (type === FRAME_DATA) {
        var client = clients.get(id)
        if (client && !client.socket.destroyed) client.socket.write(payload)
      } else if (type === FRAME_CLOSE) {
        var target = clients.get(id)
        if (target) {
          clients.delete(id)
          pausedClients.delete(target)
          try { target.socket.end() } catch (e) {}
        }
      }
    }
  }
  socket.on('data', function (chunk) {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
    processFrames()
  })
  socket.on('drain', function () {
    pausedClients.forEach(function (client) {
      pausedClients.delete(client)
      try { client.socket.resume() } catch (e) {}
    })
  })
  socket.on('close', function () { onControllerGone(socket) })
  socket.on('error', function () { socket.destroy() })
  if (buf.length > 0) processFrames()
}

server = net.createServer(function (socket) {
  socket.setNoDelay(true)
  var probe = Buffer.alloc(0)
  function onProbe(chunk) {
    probe = Buffer.concat([probe, chunk])
    var compareLen = Math.min(probe.length, CTRL_PREFIX.length)
    if (probe.subarray(0, compareLen).toString('latin1') !== CTRL_PREFIX.slice(0, compareLen)) {
      socket.removeListener('data', onProbe)
      attachClient(socket, probe)
      return
    }
    if (probe.length < CTRL_PREFIX.length) return
    var nl = probe.indexOf(10)
    if (nl === -1) {
      if (probe.length > 512) socket.destroy()
      return
    }
    var line = probe.subarray(0, nl).toString('utf8')
    var supplied = line.slice(CTRL_PREFIX.length).trim()
    if (supplied !== expectedToken) {
      socket.destroy()
      return
    }
    socket.removeListener('data', onProbe)
    attachController(socket, probe.subarray(nl + 1))
  }
  socket.on('data', onProbe)
  socket.on('error', function () { socket.destroy() })
})

server.on('error', function (err) {
  var code = err && err.code ? err.code : String(err)
  process.stderr.write(ERROR_PREFIX + code + '\\n')
  process.exit(2)
})

server.listen(port, '127.0.0.1', function () {
  var address = server.address()
  var actual = address && typeof address === 'object' ? address.port : port
  process.stdout.write(LISTEN_PREFIX + actual + '\\n')
})

process.on('uncaughtException', function (err) {
  process.stderr.write(ERROR_PREFIX + (err && err.message ? err.message : String(err)) + '\\n')
  process.exit(1)
})
`
