'use strict'

const { stat } = require('node:fs/promises')
const { pathToFileURL } = require('node:url')

function resolveRange (header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header || '')
  if (!match || (!match[1] && !match[2])) return undefined

  const first = match[1] ? Number(match[1]) : undefined
  const last = match[2] ? Number(match[2]) : undefined
  if (!size || (first !== undefined && (!Number.isSafeInteger(first) || first >= size))) return null
  if (first === undefined) return last > 0 ? { start: Math.max(0, size - last), end: size - 1 } : null

  const end = last === undefined ? size - 1 : Math.min(last, size - 1)
  return end >= first ? { start: first, end } : null
}

async function localMediaResponse (filePath, request, fetchFile) {
  const headers = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  })
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })

  const info = await stat(filePath)
  if (!info.isFile()) return new Response(null, { status: 404, headers })
  const size = info.size
  const range = request.method === 'HEAD' ? undefined : resolveRange(request.headers.get('range'), size)
  headers.set('Accept-Ranges', 'bytes')
  if (range === null) {
    headers.set('Content-Range', 'bytes */' + size)
    return new Response(null, { status: 416, headers })
  }

  const slice = range && `bytes=${range.start}-${range.end}`
  const response = await fetchFile(pathToFileURL(filePath).href, slice ? { headers: { Range: slice } } : undefined)
  if (!response.ok) return response

  for (const [name, value] of response.headers) {
    if (!headers.has(name)) headers.set(name, value)
  }
  // Electron 读取本地文件切片时可能仍返回 200，并省略长度和范围头。
  headers.set('Content-Length', String(range ? range.end - range.start + 1 : size))
  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`)

  if (request.method === 'HEAD') {
    await response.body?.cancel()
    return new Response(null, { headers })
  }
  return new Response(response.body, { status: range ? 206 : 200, headers })
}

module.exports = { localMediaResponse }
