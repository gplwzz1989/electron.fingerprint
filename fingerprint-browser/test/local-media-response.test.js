'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { pathToFileURL } = require('node:url')
const { localMediaResponse } = require('../local-media-response')

test('本地媒体为播放器返回准确的分段地址、长度与字节', async () => {
  const file = await readFile(__filename)
  const requests = []
  const fetchFile = async (url, options) => {
    assert.equal(url, pathToFileURL(__filename).href)
    const header = options?.headers?.Range
    requests.push(header)
    if (!header) return new Response(file)
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(header)
    // 模拟底层仅读出对应字节，未将分段状态和头信息传给渲染进程。
    return new Response(file.subarray(Number(start), Number(end) + 1))
  }

  const respond = (range, method) => localMediaResponse(__filename, {
    method,
    headers: new Headers(range ? { Range: range } : {})
  }, fetchFile)

  const partial = await respond('bytes=64-95')
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('Content-Range'), `bytes 64-95/${file.length}`)
  assert.equal(partial.headers.get('Content-Length'), '32')
  assert.equal(partial.headers.get('Accept-Ranges'), 'bytes')
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), file.subarray(64, 96))

  const suffix = await respond('bytes=-10')
  assert.equal(suffix.status, 206)
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), file.subarray(-10))

  const invalid = await respond(`bytes=${file.length}-`)
  assert.equal(invalid.status, 416)
  assert.equal(invalid.headers.get('Content-Range'), `bytes */${file.length}`)
  assert.equal(requests.length, 2)

  const head = await respond(undefined, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('Content-Length'), String(file.length))
})
