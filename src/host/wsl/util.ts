/** Decode `wsl.exe` CLI output: UTF-16LE on legacy WSL, UTF-8 when WSL_UTF8=1 is honored. */
export function decodeWslOutput(chunk: Buffer | string): string {
  if (typeof chunk === 'string') return chunk.replace(/^\uFEFF/, '')
  if (chunk.length === 0) return ''
  if (chunk.length >= 2 && chunk[0] === 0xff && chunk[1] === 0xfe) {
    return chunk.subarray(2).toString('utf16le')
  }
  let zeros = 0
  const sample = Math.min(chunk.length, 64)
  for (let i = 1; i < sample; i += 2) {
    if (chunk[i] === 0) zeros += 1
  }
  const odds = Math.floor(sample / 2)
  if (odds > 0 && zeros >= Math.max(1, Math.floor(odds * 0.75))) {
    const even = chunk.length % 2 === 0 ? chunk : chunk.subarray(0, chunk.length - 1)
    return even.toString('utf16le').replace(/^\uFEFF/, '')
  }
  return chunk.toString('utf8').replace(/^\uFEFF/, '')
}
