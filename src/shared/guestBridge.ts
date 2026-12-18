export const GUEST_MESSAGE_PREFIX = '__DRW_REMOTE_BRIDGE__:'
export const PICK_CHUNK_BYTES = 256 * 1024

const GUEST_BRIDGE_TEMPLATE = String.raw`(() => {
  const g = window
  if (g.__drwBridge && g.__drwBridge.installed) return true
  const UPLOAD_BRIDGE = __DRW_UPLOAD_BRIDGE__
  const PREFIX = '__DRW_REMOTE_BRIDGE__:'
  const send = (message) => {
    try { console.log(PREFIX + JSON.stringify(message)) } catch (error) {}
  }
  let seq = 1
  const pending = new Map()
  const pendingRequests = new Map()
  const pendingPicks = new Map()
  const requestPick = (input) => {
    const id = 'pick-' + seq++
    pendingPicks.set(id, { input, files: null, bytes: [] })
    send({
      type: 'pick',
      id,
      multiple: input.multiple === true,
      directory: input.webkitdirectory === true || input.hasAttribute('webkitdirectory'),
    })
  }
  const encodeBase64 = (bytes) => {
    let binary = ''
    const step = 0x8000
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + step)))
    }
    return btoa(binary)
  }
  const guessDownloadName = (href, explicitName) => {
    const raw = (explicitName || '').trim()
    if (raw) return raw
    try {
      const url = new URL(href, location.href)
      const explicitPath = url.searchParams.get('path')
      if (explicitPath) {
        const parts = explicitPath.split(/[\\/]/).filter(Boolean)
        const last = parts[parts.length - 1]
        if (last) return last
      }
      const segment = url.pathname.split('/').filter(Boolean).pop() || ''
      const decoded = decodeURIComponent(segment)
      if (decoded && decoded !== 'file' && decoded !== 'archive') return decoded
    } catch (error) {}
    return 'download'
  }
  const requestDownload = (href, explicitName) => {
    const id = 'dl-' + seq++
    const name = guessDownloadName(href, explicitName)
    pendingRequests.set(id, { href, name })
    send({ type: 'download-request', id, kind: 'download', name })
  }
  const startFetch = (id, href, name) => {
    const entry = { reader: null, bytes: null, offset: 0 }
    pending.set(id, entry)
    fetch(href, { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) {
          pending.delete(id)
          send({ type: 'tx-error', id, message: 'HTTP ' + response.status })
          return
        }
        const mediaType = response.headers.get('content-type') || ''
        const lengthHeader = Number(response.headers.get('content-length'))
        const size = Number.isFinite(lengthHeader) && lengthHeader >= 0 ? lengthHeader : 0
        if (response.body && typeof response.body.getReader === 'function') {
          entry.reader = response.body.getReader()
        } else {
          entry.bytes = new Uint8Array(await response.arrayBuffer())
        }
        send({ type: 'tx-start', id, kind: 'download', name, mediaType, size })
      })
      .catch((error) => {
        pending.delete(id)
        send({ type: 'tx-error', id, message: error && error.message ? error.message : String(error) })
      })
  }
  const onClick = (event) => {
    const target = event.target
    if (target && target.tagName === 'INPUT' && target.type === 'file') {
      if (!UPLOAD_BRIDGE) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      if (target.disabled === true) return
      requestPick(target)
      return
    }
    const anchor = target && target.closest ? target.closest('a[href]') : null
    if (!anchor) return
    const hasDownloadAttr = anchor.hasAttribute('download')
    let url
    try {
      url = new URL(anchor.href || '', location.href)
    } catch (error) {
      return
    }
    const isBlob = url.protocol === 'blob:' || url.protocol === 'data:'
    const isHttp = url.protocol === 'http:' || url.protocol === 'https:'
    if (!isBlob && !isHttp) return
    const sameOriginHttp = isHttp && url.origin === location.origin
    const downloadQuery = sameOriginHttp && (url.searchParams.has('download') || /\/download(?:$|\/)/i.test(url.pathname))
    if (!hasDownloadAttr && !downloadQuery) return
    if (!isBlob && !hasDownloadAttr && !sameOriginHttp) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    const explicitName = anchor.getAttribute('download') || ''
    requestDownload(url.href, explicitName)
  }
  g.addEventListener('click', onClick, true)
  if (UPLOAD_BRIDGE) {
    const proto = g.HTMLInputElement && g.HTMLInputElement.prototype
    const originalShowPicker = proto && proto.showPicker
    if (proto && originalShowPicker) {
      proto.showPicker = function () {
        if (this && this.type === 'file') {
          if (this.disabled === true) return
          requestPick(this)
          return
        }
        return originalShowPicker.apply(this, arguments)
      }
    }
  }
  g.__drwBridge = {
    installed: true,
    pickBegin(id, files) {
      const entry = pendingPicks.get(id)
      if (!entry) return false
      entry.files = Array.isArray(files) ? files : []
      entry.bytes = entry.files.map(() => [])
      return true
    },
    pickChunk(id, index, data) {
      const entry = pendingPicks.get(id)
      if (!entry || !entry.bytes || !entry.bytes[index]) return false
      try {
        const binary = atob(String(data))
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        entry.bytes[index].push(bytes)
        return true
      } catch (error) {
        pendingPicks.delete(id)
        return false
      }
    },
    pickDone(id) {
      const entry = pendingPicks.get(id)
      pendingPicks.delete(id)
      if (!entry || !entry.files) return false
      try {
        const files = entry.files.map((meta, index) => {
          const blob = new Blob(entry.bytes[index] || [], { type: meta.type || '' })
          const file = new File([blob], meta.name || 'file', { type: meta.type || '', lastModified: Date.now() })
          if (meta.relativePath) {
            try { Object.defineProperty(file, 'webkitRelativePath', { value: meta.relativePath }) } catch (error) {}
          }
          return file
        })
        const input = entry.input
        if (!input || !input.isConnected) return false
        const dt = new DataTransfer()
        for (let i = 0; i < files.length; i += 1) dt.items.add(files[i])
        input.files = dt.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      } catch (error) {
        return false
      }
    },
    pickCancel(id) {
      pendingPicks.delete(id)
      return true
    },
    downloadStart(id) {
      const request = pendingRequests.get(id)
      if (!request) return false
      pendingRequests.delete(id)
      startFetch(id, request.href, request.name)
      return true
    },
    downloadCancel(id) {
      pendingRequests.delete(id)
      return true
    },
    pull(id) {
      const entry = pending.get(id)
      if (!entry) return null
      if (entry.reader) {
        return (async () => {
          const target = 512 * 1024
          const parts = []
          let total = 0
          let done = false
          while (total < target) {
            const chunk = await entry.reader.read()
            if (chunk.done) {
              done = true
              break
            }
            if (chunk.value && chunk.value.byteLength > 0) {
              parts.push(chunk.value)
              total += chunk.value.byteLength
            }
          }
          let bytes
          if (parts.length === 0) {
            bytes = new Uint8Array(0)
          } else if (parts.length === 1) {
            bytes = parts[0]
          } else {
            bytes = new Uint8Array(total)
            let offset = 0
            for (let i = 0; i < parts.length; i += 1) {
              bytes.set(parts[i], offset)
              offset += parts[i].byteLength
            }
          }
          const data = bytes.byteLength > 0 ? encodeBase64(bytes) : ''
          if (done) {
            try { if (entry.reader && entry.reader.releaseLock) entry.reader.releaseLock() } catch (error) {}
            pending.delete(id)
          }
          return { data, done }
        })()
      }
      const bytes = entry.bytes || new Uint8Array(0)
      if (entry.offset >= bytes.length) {
        pending.delete(id)
        return { data: '', done: true }
      }
      const end = Math.min(bytes.length, entry.offset + 512 * 1024)
      const data = encodeBase64(bytes.subarray(entry.offset, end))
      entry.offset = end
      const done = entry.offset >= bytes.length
      if (done) pending.delete(id)
      return { data, done }
    },
    cancelPull(id) {
      const entry = pending.get(id)
      if (!entry) return false
      pending.delete(id)
      try { if (entry.reader && entry.reader.cancel) entry.reader.cancel() } catch (error) {}
      return true
    },
  }
  return true
})()`

export function guestBridgeScript(upload: boolean): string {
  return GUEST_BRIDGE_TEMPLATE.replace('__DRW_UPLOAD_BRIDGE__', upload ? 'true' : 'false')
}

