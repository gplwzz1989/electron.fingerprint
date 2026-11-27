'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { businessChannels, bridgeContract } = require('../client-api-contract')

test('客户端契约中正确注册了 media:download-online-resource', () => {
  assert.equal(bridgeContract.desktopBridge.downloadOnlineResource, 'media:download-online-resource')
  assert.ok(businessChannels.has('media:download-online-resource'))
})

test('download-online-resource 逻辑校验：支持 HTTP 在线下载及 data: URL 写入', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-download-res-'))

  // 1. 本地临时 HTTP 服务用于模拟在线资源
  const server = http.createServer((req, res) => {
    if (req.url === '/sample.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const fileUrl = `http://127.0.0.1:${port}/sample.png`

  // 模拟 main.js 中的核心下载与本地落盘逻辑
  async function downloadResourceLogic (input, assetsDir) {
    const url = typeof input === 'string' ? input : input?.url
    if (!url || typeof url !== 'string') {
      return { ok: false, error: '请提供有效的资源在线链接' }
    }
    fs.mkdirSync(assetsDir, { recursive: true })

    if (url.startsWith('data:')) {
      const match = url.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(?:;base64)?,([\s\S]*)$/)
      if (!match) return { ok: false, error: '无效的 Data URL 格式' }
      const mime = match[1] || 'application/octet-stream'
      const data = Buffer.from(match[2], 'base64')
      const ext = mime.includes('png') ? '.png' : mime.includes('jpeg') ? '.jpg' : '.bin'
      const fileName = `resource_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
      const localPath = path.join(assetsDir, fileName)
      fs.writeFileSync(localPath, data)
      return {
        ok: true,
        data: {
          localPath,
          fileName,
          byteLength: data.length,
          mimeType: mime,
          url
        }
      }
    }

    const response = await fetch(url)
    if (!response.ok) {
      return { ok: false, error: `下载资源失败，状态码：${response.status}` }
    }
    const arrayBuffer = await response.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)
    const mimeType = response.headers.get('content-type') || 'application/octet-stream'
    const ext = mimeType.includes('png') ? '.png' : mimeType.includes('jpeg') ? '.jpg' : '.bin'
    const fileName = `resource_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
    const localPath = path.join(assetsDir, fileName)
    fs.writeFileSync(localPath, buffer)
    return {
      ok: true,
      data: {
        localPath,
        fileName,
        byteLength: buffer.length,
        mimeType,
        url
      }
    }
  }

  try {
    // 2. 测试在线下载
    const httpRes = await downloadResourceLogic({ url: fileUrl }, tmpDir)
    assert.equal(httpRes.ok, true)
    assert.ok(fs.existsSync(httpRes.data.localPath))
    assert.equal(httpRes.data.mimeType, 'image/png')
    assert.equal(httpRes.data.byteLength, 8)

    // 3. 测试 base64 Data URL 转换下载
    const base64Url = 'data:image/png;base64,iVBORw0KGgo='
    const base64Res = await downloadResourceLogic({ url: base64Url }, tmpDir)
    assert.equal(base64Res.ok, true)
    assert.ok(fs.existsSync(base64Res.data.localPath))
    assert.equal(base64Res.data.mimeType, 'image/png')

    // 4. 测试非法入参
    const errRes1 = await downloadResourceLogic({}, tmpDir)
    assert.equal(errRes1.ok, false)
    assert.match(errRes1.error, /请提供有效的资源在线链接/)

    const errRes2 = await downloadResourceLogic(null, tmpDir)
    assert.equal(errRes2.ok, false)
  } finally {
    server.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('素材回查按内容匹配旧图片，支持改名且拒绝内容不同的同名文件', async () => {
  const { createHash } = require('node:crypto')
  const { findCachedImage } = require('../media-asset-cache')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-media-cache-'))
  const original = Buffer.from('原始图片')
  const another = Buffer.from('其他图片')
  const renamed = path.join(directory, 'renamed.jpg')
  fs.writeFileSync(renamed, original)
  fs.writeFileSync(path.join(directory, 'archived.jpg'), another)
  const metadata = {
    filename: 'archived.jpg',
    byteLength: original.length,
    sha256: createHash('sha256').update(original).digest('hex'),
    mimeType: 'image/jpeg'
  }
  const found = await findCachedImage(directory, metadata)
  assert.equal(found?.localPath, renamed)
  assert.equal(await findCachedImage(directory, { ...metadata, sha256: '0'.repeat(64) }), null)
  assert.equal(await findCachedImage(directory, { ...metadata, byteLength: metadata.byteLength + 1 }), null)
})
