'use strict'

const { createReadStream } = require('node:fs')
const { lstat, readdir } = require('node:fs/promises')
const { createHash } = require('node:crypto')
const path = require('node:path')

const mediaExtensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4' }
const pendingListings = new Map()

function sanitizeMediaFileName (name) {
  return (typeof name === 'string' ? name : '').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim()
}

function listCachedMediaBySize (directory) {
  const current = pendingListings.get(directory)
  if (current) return current
  const listing = (async () => {
    const bySize = new Map()
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.') || !/\.(jpe?g|png|webp|gif|mp4)$/i.test(entry.name)) continue
      const stat = await lstat(path.join(directory, entry.name)).catch(() => null)
      if (!stat?.isFile()) continue
      if (!bySize.has(stat.size)) bySize.set(stat.size, [])
      bySize.get(stat.size).push(entry.name)
    }
    return bySize
  })()
  pendingListings.set(directory, listing)
  // 连续打开素材库时复用目录扫描，候选文件读取前仍核验大小和哈希。
  setTimeout(() => pendingListings.delete(directory), 3000).unref()
  return listing
}

async function matchesFile (localPath, size, expectedHash) {
  try {
    const stat = await lstat(localPath)
    if (!stat.isFile() || stat.size !== size) return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(localPath)) hash.update(chunk)
    return hash.digest('hex') === expectedHash
  } catch {
    return false
  }
}

async function findCachedMedia (directory, input) {
  const extension = mediaExtensions[input.mimeType]
  const expectedHash = typeof input.sha256 === 'string' ? input.sha256.toLowerCase() : ''
  const size = input.byteLength
  const maxSize = (extension === 'mp4' ? 2048 : 100) * 1024 * 1024
  if (typeof extension !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash) || !Number.isSafeInteger(size) || size <= 0 || size > maxSize) return null

  let fileName = sanitizeMediaFileName(input.filename)
  if (!fileName || fileName === '.' || fileName === '..') return null
  if (!path.extname(fileName)) fileName += '.' + extension
  const toResult = name => ({ localPath: path.join(directory, name), fileName: name, byteLength: size, mimeType: input.mimeType, cached: true })
  if (await matchesFile(path.join(directory, fileName), size, expectedHash)) return toResult(fileName)

  const bySize = await listCachedMediaBySize(directory)
  for (const candidate of bySize.get(size) ?? []) {
    if (candidate !== fileName && (extension !== 'mp4' || /\.mp4$/i.test(candidate)) && await matchesFile(path.join(directory, candidate), size, expectedHash)) return toResult(candidate)
  }
  return null
}

module.exports = { findCachedMedia, findCachedImage: findCachedMedia, sanitizeMediaFileName }
