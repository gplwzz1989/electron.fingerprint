const test = require('node:test')
const assert = require('node:assert/strict')
const { MediaPublishHost } = require('../media-publish-host')
const { MediaNodeRuntime } = require('../media-publish-runtime')

for (const scenario of ['success', 'cancel', 'bad-hash', 'stale']) test(`私有验证通道校验版本与活动任务并支持取消：${scenario}`, { skip: !process.env.MEDIA_NODE_TEST_RELEASE }, async () => {
  // 明确的进程边界夹具：不打开平台页面，不使用真实账号；文件完整性仍核验实际构建包。
  const fs = require('node:fs'), path = require('node:path')
  const directory = process.env.MEDIA_NODE_TEST_RELEASE
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'node-manifest.json'), 'utf8'))
  const replies = [], events = [], child = { connected: true, send: value => replies.push(value), kill() {} }
  const runtime = new MediaNodeRuntime({ stateDirectory: 'unused-test-state', encryptionKey: new Uint8Array(32), onEvent: event => events.push(event) })
  runtime.child = child; runtime.activeJobs.set('job', 1)
  let calls = 0, entered
  const started = new Promise(resolve => { entered = resolve })
  runtime.verificationModule = { sha256: manifest.entry.sha256, execute: async ({ request, signal }) => {
    calls++; assert.equal(request.params.private, 'secret'); entered()
    if (scenario === 'cancel') return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('离线取消')), { once: true }))
    return { session: request.context.session }
  } }
  const request = { requestId: 'private-request', jobId: 'job', taskId: 'task', platformKey: 'weibo', contentType: 'article', params: { private: 'secret' }, response: { code: -110 }, context: { expectedUserId: '123', session: { cookies: [{ name: 'SUB', value: 'offline-only', domain: '.weibo.com' }] } } }
  try {
    const release = { directory, manifest: scenario === 'bad-hash' ? { ...manifest, entry: { ...manifest.entry, sha256: '0'.repeat(64) } } : manifest }
    runtime.receive({ type: 'verification-request', request }, scenario === 'stale' ? { ...child } : child, release)
    if (scenario === 'success') runtime.receive({ type: 'verification-request', request }, child, release)
    if (scenario === 'cancel') { await started; runtime.receive({ type: 'verification-cancel', id: request.requestId }, child, release) }
    await Promise.all([...runtime.verifications.values()].map(item => item.completion))
    assert.equal(calls, scenario === 'success' || scenario === 'cancel' ? 1 : 0)
    assert.equal(replies.length, scenario === 'stale' ? 0 : 1)
    if (replies.length) { assert.equal(replies[0].type, 'verification-reply'); assert.equal(replies[0].result.ok, scenario === 'success') }
    assert.equal(events.length, 0); assert.equal(runtime.verifications.size, 0)
  } finally { await runtime.dispose({ mode: 'cancel' }) }
})

test('服务端已组装但尚未交给包的任务返回待提交，跨来源任务仍拒绝读取', async () => {
  const host = new MediaPublishHost({ homeUrl: 'https://workspace.example/', getHome: () => null })
  const reply = await host.read({ taskIds: ['prepared-task'] })
  assert.deepEqual(reply, { ok: true, data: { snapshots: [], events: [], pendingTaskIds: ['prepared-task'] } })
  // 仅测试归属登记，不启动 Node 进程或发起任何网络请求。
  host.owners.set('foreign-task', { source: 'https://foreign.example/', dispatchId: 'test-dispatch', taskId: 'foreign-task' })
  await assert.rejects(host.read({ taskIds: ['foreign-task'] }), error => error.code === 'PERMISSION_DENIED')
})

test('视频与封面来源逐项校验，网页不能通过新分支读取本机文件或外部素材', async () => {
  const host = new MediaPublishHost({ homeUrl: 'https://workspace.example/', getHome: () => null })
  const calls = []
  // 只验证受控输入与转发，不启动平台执行，不使用真实账号。
  host.runtime = { call: async input => { calls.push(input); return { ok: true, data: { accepted: [], rejected: [] } } } }
  host.persist = async () => {}
  const source = path => ({ source: { kind: 'url', url: 'https://workspace.example/' + path } })
  const command = { protocol: 'client-media/1', requestId: 'test-video-request', items: [{ dispatchId: 'test-video-dispatch', task: { taskId: 'test-video-task', contentType: 'video', content: { video: source('video'), covers: { primary: source('cover') } } } }] }
  assert.equal((await host.submit(command)).ok, true)
  assert.equal(calls.length, 1)
  const foreign = structuredClone(command)
  foreign.items[0].task.content.covers.primary.source.url = 'https://foreign.example/cover'
  await assert.rejects(host.submit(foreign), error => error.code === 'ASSET_INVALID')
  const foreignVertical = structuredClone(command)
  foreignVertical.items[0].task.content.covers.vertical = { source: { kind: 'url', url: 'https://foreign.example/vertical' } }
  await assert.rejects(host.submit(foreignVertical), error => error.code === 'ASSET_INVALID')
  foreignVertical.items[0].task.content.covers.vertical.source = { kind: 'file', path: 'C:/private-vertical.png' }
  await assert.rejects(host.submit(foreignVertical), error => error.code === 'ASSET_INVALID')
  const local = structuredClone(command)
  local.items[0].task.content.video.source = { kind: 'file', path: 'C:/private-file.mp4' }
  await assert.rejects(host.submit(local), error => error.code === 'ASSET_INVALID')
  assert.equal(calls.length, 1)

  // 授权受信任本地文件后，应正常放行直发
  host.allowLocalFile('C:/my-authorized-video.mp4')
  const authorizedLocal = structuredClone(command)
  authorizedLocal.items[0].task.content.covers.vertical = source('vertical')
  authorizedLocal.items[0].task.content.video.source = { kind: 'file', path: 'C:/my-authorized-video.mp4' }
  const reply = await host.submit(authorizedLocal)
  assert.equal(reply.ok, true)
  assert.equal(calls.length, 2)
})

test('功能包初始化失败退出后，能够切换到已校验的有效版本', { skip: !process.env.MEDIA_NODE_TEST_RELEASE }, async () => {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'media-runtime-recovery-'))
  const release = process.env.MEDIA_NODE_TEST_RELEASE
  const manifest = JSON.parse(await fs.readFile(path.join(release, 'node-manifest.json'), 'utf8'))
  const runtime = new MediaNodeRuntime({ stateDirectory: path.join(directory, 'state'), encryptionKey: new Uint8Array(32).fill(21), onEvent: async () => {} })
  let timer
  try {
    await assert.rejects(runtime.useRelease({ directory: release, manifest: { ...manifest, version: '0.0.0' } }))
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.ok(runtime.child.signalCode)
    await Promise.race([runtime.useRelease({ directory: release, manifest }), new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('有效版本切换未完成。')), 5000) })])
    assert.equal(runtime.current.version, manifest.version)
    assert.equal((await runtime.call({ operation: 'getCapabilities', payload: { contentType: 'video' } })).ok, true)
  } finally {
    clearTimeout(timer); await runtime.dispose({ mode: 'cancel' })
    const recycle = path.join(os.tmpdir(), '媒体测试回收站'); await fs.mkdir(recycle, { recursive: true }); await fs.rename(directory, path.join(recycle, path.basename(directory)))
  }
})

test('本地同版本功能包缓存摘要与安装包内置版本不一致时，启动时使用内置包刷新缓存', async () => {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto')
  const { MediaNodePackages } = require('../media-publish-packages')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-packages-refresh-'))
  const cacheDir = path.join(root, 'packages')
  const bundledDir = path.join(root, 'bundled')
  const makeRelease = async (dir, code, version = '0.4.4') => {
    const buf = Buffer.from(code, 'utf8')
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    const manifest = { format: 'media-platform-node-release/1', version, apiVersion: 'media-platform-api/1', runtime: { kind: 'node', minVersion: '22.0.0' }, entry: { file: 'index.cjs', sha256, bytes: buf.length } }
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'index.cjs'), buf)
    await fs.writeFile(path.join(dir, 'node-manifest.json'), JSON.stringify(manifest))
    return manifest
  }
  try {
    const oldManifest = await makeRelease(path.join(cacheDir, 'temp'), 'module.exports = { tag: "old" };')
    const oldDirName = `${oldManifest.version}-${oldManifest.entry.sha256.slice(0, 12)}`
    await fs.rename(path.join(cacheDir, 'temp'), path.join(cacheDir, oldDirName))
    await fs.writeFile(path.join(cacheDir, 'current.json'), JSON.stringify({ release: oldDirName }))
    const bundledManifest = await makeRelease(bundledDir, 'module.exports = { tag: "new" };')
    const used = []
    const runtime = { async useRelease(input) { used.push(input.manifest.entry.sha256); this.current = input.manifest } }
    const packages = new MediaNodePackages({ directory: cacheDir, bundledDirectory: bundledDir, url: '', channel: 'dev', runtime })
    await packages.initialize()
    assert.deepEqual(used, [oldManifest.entry.sha256, bundledManifest.entry.sha256])
    const currentPointer = JSON.parse(await fs.readFile(path.join(cacheDir, 'current.json'), 'utf8'))
    assert.equal(currentPointer.release, `${bundledManifest.version}-${bundledManifest.entry.sha256.slice(0, 12)}`)
  } finally {
    const recycle = path.join(os.tmpdir(), '媒体测试回收站'); await fs.mkdir(recycle, { recursive: true }); await fs.rename(root, path.join(recycle, path.basename(root)))
  }
})

test('ChatGPT 图片生成与会话清理通过独立 Node Worker 执行，不再依赖客户端 WebView', async () => {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto')
  const mainSource = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8')
  assert.equal(mainSource.includes('ChatGPTImageBrowser'), false)
  assert.equal(mainSource.includes('media-publish-chatgpt-browser'), false)
  await assert.rejects(fs.access(path.join(__dirname, '../media-publish-chatgpt-browser.js')))

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'media-chatgpt-node-'))
  const bundleCode = [
    'module.exports = {',
    '  apiVersion: "media-platform-api/1",',
    '  packageVersion: "0.4.15",',
    '  createMediaPlatform () {',
    '    return { getCapabilities () {}, submitPublish () {}, queryPublishOptions () {}, getPlatformIdentity () {}, getPublishState () {}, cancelPublish () {}, resumePublish () {}, checkPublishStatus () {}, async dispose () { return { ok: true } } }',
    '  },',
    '  async *generateChatGPTText (input) {',
    '    yield { type: "progress", message: "正在向 ChatGPT 发送文章创作请求…" }',
    '    yield { type: "text-delta", delta: "# 标题\\n\\n正文", text: "# 标题\\n\\n正文" }',
    '    yield { type: "complete", result: { platform: "chatgpt", kind: "text", conversation: { id: "11111111-2222-3333-4444-555555555555" }, text: "# 标题\\n\\n正文", replyText: "# 标题\\n\\n正文", artifacts: [], images: [], music: [] } }',
    '  },',
    '  async *generateChatGPTImages (input) {',
    '    yield { type: "progress", message: "正在提交到 ChatGPT…" }',
    '    const img = { id: "file_123", mimeType: "image/png", width: 1024, height: 1024, base64: "iVBORw0KGgo=" }',
    '    yield { type: "image", image: img }',
    '    yield { type: "complete", result: { platform: "chatgpt", kind: "image", conversation: { id: "11111111-2222-3333-4444-555555555555" }, images: [img] } }',
    '  },',
    '  async deleteChatGPTConversation (input) {',
    '    return { platform: "chatgpt", conversationId: input.conversationId, deleted: true }',
    '  }',
    '};'
  ].join('\n')
  const buf = Buffer.from(bundleCode, 'utf8')
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
  const manifest = { format: 'media-platform-node-release/1', version: '0.4.15', apiVersion: 'media-platform-api/1', runtime: { kind: 'node', minVersion: '22.0.0' }, entry: { file: 'index.cjs', sha256, bytes: buf.length } }
  await fs.writeFile(path.join(directory, 'index.cjs'), buf)
  await fs.writeFile(path.join(directory, 'node-manifest.json'), JSON.stringify(manifest))

  const runtime = new MediaNodeRuntime({ stateDirectory: path.join(directory, 'state'), encryptionKey: new Uint8Array(32).fill(7), onEvent: async () => {} })
  const events = []
  try {
    await runtime.useRelease({ directory, manifest })
    const generated = await runtime.generateAi({ platform: 'chatgpt', kind: 'image', cookie: 'oai-did=test; __Secure-next-auth.session-token=tok', prompt: '画一只小狗', userAgent: 'Mozilla/5.0', stream: true }, ev => events.push(ev))
    assert.equal(generated.ok, true)
    assert.equal(generated.data.platform, 'chatgpt')
    assert.equal(generated.data.conversation.id, '11111111-2222-3333-4444-555555555555')
    assert.equal(generated.data.images[0].id, 'chatgpt-file_123')
    assert.equal(generated.data.images[0].url, 'data:image/png;base64,iVBORw0KGgo=')
    assert.equal(events.some(ev => ev.type === 'progress'), true)
    assert.equal(events.some(ev => ev.type === 'image' && ev.image?.url === 'data:image/png;base64,iVBORw0KGgo='), true)

    const textEvents = []
    const textGenerated = await runtime.generateAi({ platform: 'chatgpt', kind: 'text', cookie: 'oai-did=test; __Secure-next-auth.session-token=tok', prompt: '写一篇短文', userAgent: 'Mozilla/5.0', stream: true }, ev => textEvents.push(ev))
    assert.equal(textGenerated.ok, true)
    assert.equal(textGenerated.data.platform, 'chatgpt')
    assert.equal(textGenerated.data.kind, 'text')
    assert.equal(textGenerated.data.text, '# 标题\n\n正文')
    assert.equal(textEvents.some(ev => ev.type === 'text-delta' && ev.text === '# 标题\n\n正文'), true)

    const deleted = await runtime.deleteChatGPTConversation({ cookie: 'oai-did=test', conversationId: '11111111-2222-3333-4444-555555555555', userAgent: 'Mozilla/5.0' })
    assert.deepEqual(deleted, { ok: true, data: { platform: 'chatgpt', conversationId: '11111111-2222-3333-4444-555555555555', deleted: true } })
  } finally {
    await runtime.dispose({ mode: 'cancel' })
    const recycle = path.join(os.tmpdir(), '媒体测试回收站'); await fs.mkdir(recycle, { recursive: true }); await fs.rename(directory, path.join(recycle, path.basename(directory)))
  }
})
