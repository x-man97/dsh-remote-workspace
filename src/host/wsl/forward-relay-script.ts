/**
 * In-distro one-way TCP relay for WSL remote-connection targets.
 * Listens on WSL loopback (reachable from Windows through localhost forwarding) and forwards
 * each accepted socket to the selected non-loopback WSL interface address.
 */
export const WSL_FORWARD_RELAY_SCRIPT = `'use strict'
var net = require('net')

function argValue(name) {
  var index = process.argv.indexOf(name)
  return index !== -1 && index + 1 < process.argv.length ? process.argv[index + 1] : ''
}

var targetHost = argValue('--host')
var targetPort = parseInt(argValue('--port'), 10)
if (targetHost === '' || !(targetPort > 0 && targetPort <= 65535)) {
  process.stderr.write('DRW_FORWARD_ERROR invalid target\\n')
  process.exit(2)
}

var server = net.createServer(function (client) {
  client.setNoDelay(true)
  var upstream = net.connect({ host: targetHost, port: targetPort })
  upstream.setNoDelay(true)
  var closed = false
  function destroyBoth() {
    if (closed) return
    closed = true
    try { client.destroy() } catch (e) {}
    try { upstream.destroy() } catch (e) {}
  }
  client.on('error', destroyBoth)
  upstream.on('error', destroyBoth)
  client.on('close', function () { try { upstream.destroy() } catch (e) {} })
  upstream.on('close', function () { try { client.destroy() } catch (e) {} })
  client.pipe(upstream)
  upstream.pipe(client)
})

server.on('error', function (error) {
  var detail = error && (error.code || error.message) ? (error.code || error.message) : String(error)
  process.stderr.write('DRW_FORWARD_ERROR ' + detail + '\\n')
  process.exit(2)
})

server.listen(0, '127.0.0.1', function () {
  var address = server.address()
  var port = address && typeof address === 'object' ? address.port : 0
  process.stdout.write('DRW_FORWARD_LISTENING ' + port + '\\n')
})

process.on('SIGTERM', function () { process.exit(0) })
process.on('SIGINT', function () { process.exit(0) })
`
