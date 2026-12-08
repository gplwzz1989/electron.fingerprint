const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const { SessionObserver } = require('../session-observer')

function fixture (frames = []) {
  // 仅在隔离单元测试中构造 Electron 事件源，真实运行时另有 HTTPS 验收。
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  const debuggerApi = Object.assign(new EventEmitter(), {
    attached: false,
    isAttached () { return this.attached },
    attach () { this.attached = true },
    detach () { this.attached = false },
    async sendCommand () { return {} }
  })
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, isLoading: () => false, debugger: debuggerApi, mainFrame: { framesInSubtree: frames }, session: { cookies: { get: async () => [], flushStore: async () => {} } } })
  const observer = new SessionObserver({ getTab: () => ({ kind: 'managed', view: { webContents: contents } }) })
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  return { observer, owner, contents, privateKey, input: { tabId: 'test-only', operationId: 'test-operation', origins: ['https://example.com'], publicKey, storageKeys: ['a', 'b'] } }
}

test('文档采集仅允许显式路径和 HTTPS 来源，正文仅作为文本返回且不执行', async () => {
  const state = fixture()
  const { id } = await state.observer.open(state.owner, { ...state.input, paths: ['/api/identity'], documentPaths: ['/cgi-bin/home'] })
  const job = state.observer.get(state.owner, id)
  const html = '<script>throw new Error("不能执行页面代码")</script><div>官方登录页测试夹具</div>'
  state.contents.debugger.sendCommand = async () => ({ body: Buffer.from(html).toString('base64'), base64Encoded: true })
  for (const [requestId, url] of [['outside', 'https://other.test/cgi-bin/home'], ['wrong-path', 'https://example.com/cgi-bin/home-other'], ['allowed', 'https://example.com/cgi-bin/home?token=test']]) {
    await job.listener({}, 'Network.responseReceived', { requestId, type: 'Document', response: { url, status: 200 } })
    await job.listener({}, 'Network.loadingFinished', { requestId, encodedDataLength: 100 })
  }
  assert.equal(job.responses.length, 1)
  assert.equal(job.responses[0].body, html)
  await job.listener({}, 'Network.responseReceived', { requestId: 'oversize', type: 'Document', response: { url: 'https://example.com/cgi-bin/home', status: 200 } })
  await job.listener({}, 'Network.loadingFinished', { requestId: 'oversize', encodedDataLength: 3 * 1024 * 1024 })
  assert.equal(job.responses.length, 1)
  await state.observer.close(state.owner, id)
  await assert.rejects(state.observer.open(state.owner, { ...state.input, documentPaths: ['https://other.test/'] }), /文档观察路径/)
})

test('同来源多个 frame 合并存储字段，忽略其他来源', async () => {
  const state = fixture([
    { url: 'https://example.com/', executeJavaScript: async () => ({ a: 'secret-a' }) },
    { url: 'https://example.com/frame', executeJavaScript: async () => ({ b: 'secret-b' }) },
    { url: 'https://other.example/', executeJavaScript: async () => { throw new Error('不应读取其他来源') } }
  ])
  const { id } = await state.observer.open(state.owner, state.input)
  const result = await state.observer.read(state.owner, { id })
  assert.deepEqual(result.storageKeys['https://example.com'], ['a', 'b'])
  assert(!JSON.stringify(result).includes('secret-'))
  assert.throws(() => state.observer.get({}, id), /已结束/)
  await state.observer.close(state.owner, id)
})

test('取消发生在异步存储采集期间时，不返回已取消任务的数据', async () => {
  let finish
  const state = fixture([{ url: 'https://example.com/', executeJavaScript: () => new Promise(resolve => { finish = resolve }) }])
  const { id } = await state.observer.open(state.owner, state.input)
  const reading = state.observer.read(state.owner, { id })
  await state.observer.close(state.owner, id)
  finish({ a: 'cancelled-secret' })
  await assert.rejects(reading, /已结束/)
  assert.equal(state.observer.jobs.size, 0)
})

test('按平台页面核验出的身份与原 UID 不同，客户端拒绝加密采集', async () => {
  const state = fixture()
  const { id } = await state.observer.open(state.owner, state.input)
  try {
    await assert.rejects(state.observer.capture(state.owner, { id, identity: { platformUserId: '654321' } }, {
      mode: 'reauthorize', expectedUserId: '123456', platform: { key: 'douyin' }
    }), { code: 'ACCOUNT_MISMATCH' })
  } finally { await state.observer.close(state.owner, id) }
})

test('新授权和重新授权均从凭据页加载完成开始等待，超时不得返回授权结果', async () => {
  for (const [mode, complete] of [['authorize', true], ['reauthorize', false]]) {
    let loaded = false
    const state = fixture([{ url: 'https://example.com/', executeJavaScript: async () => {
      assert(loaded)
      return complete ? { a: 'isolated-publish-key', b: 'isolated-publish-ticket' } : { a: 'isolated-publish-key' }
    } }])
    const { id } = await state.observer.open(state.owner, state.input)
    const authorization = {
      mode, expectedUserId: '123456', platform: { key: 'douyin', accountInfo: true, publishCredentialsTimeoutMs: 40 },
      signal: new AbortController().signal,
      openPublishCredentialsPage: async () => { await new Promise(resolve => setTimeout(resolve, 60)); loaded = true; return { ok: true } },
      hasPublishCredentials: storage => Boolean(storage['https://example.com']?.b)
    }
    try {
      const result = state.observer.capture(state.owner, { id, identity: { platformUserId: '123456' } }, authorization)
      if (complete) assert((await result).ciphertext)
      else await assert.rejects(result, { code: 'PUBLISH_CREDENTIALS_TIMEOUT' })
    } finally { await state.observer.close(state.owner, id) }
  }
})

test('等待发布凭据时取消会立即中止采集，即使网页读取仍未返回', async () => {
  const controller = new AbortController()
  let startReading
  const reading = new Promise(resolve => { startReading = resolve })
  const state = fixture([{ url: 'https://example.com/', executeJavaScript: () => {
    startReading()
    return new Promise(() => {})
  } }])
  const { id } = await state.observer.open(state.owner, state.input)
  const capture = state.observer.capture(state.owner, { id, identity: { platformUserId: '123456' } }, {
    mode: 'reauthorize', platform: { key: 'douyin', accountInfo: true, publishCredentialsTimeoutMs: 10000 }, signal: controller.signal,
    openPublishCredentialsPage: async () => ({ ok: true }), hasPublishCredentials: () => false
  })
  try {
    await reading
    controller.abort()
    await assert.rejects(capture, { name: 'AbortError' })
  } finally { await state.observer.close(state.owner, id) }
})

test('首页文档导航清理监听，保留其他调试使用者的连接', async () => {
  const state = fixture(); const { id } = await state.observer.open(state.owner, state.input)
  const otherListener = () => {}; state.contents.debugger.on('message', otherListener)
  state.owner.emit('did-start-navigation', {}, 'https://example.com/#accounts', true, true)
  assert.equal(state.observer.jobs.size, 1)
  state.owner.emit('did-start-navigation', {}, 'https://example.com/new', false, true)
  assert.equal(state.observer.jobs.size, 0)
  assert.equal(state.contents.debugger.isAttached(), true)
  assert.equal(state.contents.debugger.listenerCount('message'), 1)
  assert.throws(() => state.observer.get(state.owner, id), /已结束/)
})

test('Other 分类的匹配授权接口也被解析，诊断仅返回计数和分类', async () => {
  const state = fixture(); const { id } = await state.observer.open(state.owner, state.input)
  state.contents.debugger.sendCommand = async () => ({ body: JSON.stringify({ finderUser: { id: 'isolated-test' } }), base64Encoded: false })
  state.contents.debugger.emit('message', {}, 'Network.responseReceived', { requestId: 'test-other', type: 'Other', response: { url: 'https://example.com/auth_data', status: 200 } })
  state.contents.debugger.emit('message', {}, 'Network.loadingFinished', { requestId: 'test-other', encodedDataLength: 60 })
  await new Promise(resolve => setImmediate(resolve))
  const result = await state.observer.read(state.owner, { id })
  assert.equal(result.responses.length, 1)
  assert.equal(result.diagnostics.lastType, 'Other')
  assert.equal(result.diagnostics.parsedResponses, 1)
  assert(!JSON.stringify(result.diagnostics).includes('isolated-test'))
  await state.observer.close(state.owner, id)
})

test('同步日志抛出 EPIPE 不影响匹配、解析和加密采集', async () => {
  const state = fixture()
  state.observer.logger = { info () { throw Object.assign(new Error('测试关闭管道'), { code: 'EPIPE' }) }, warn () { throw Object.assign(new Error('测试关闭管道'), { code: 'EPIPE' }) } }
  const { id } = await state.observer.open(state.owner, state.input)
  const job = state.observer.get(state.owner, id)
  state.contents.debugger.sendCommand = async () => ({ body: JSON.stringify({ finderUser: { id: 'isolated-test' } }), base64Encoded: false })
  await job.listener({}, 'Network.responseReceived', { requestId: 'valid', type: 'Other', response: { url: 'https://example.com/auth_data', status: 200 } })
  await job.listener({}, 'Network.loadingFinished', { requestId: 'valid', encodedDataLength: 60 })
  const result = await state.observer.read(state.owner, { id })
  assert.equal(result.responses.length, 1)
  assert.equal(result.diagnostics.parsedResponses, 1)
  assert.equal(result.diagnostics.failedResponses, 0)
  const envelope = await state.observer.capture(state.owner, { id })
  assert(envelope.ciphertext); assert(envelope.tag)
  await job.listener({}, 'Network.responseReceived', { requestId: 'invalid', type: 'Other', response: { url: 'https://example.com/auth_data', status: 200 } })
  state.contents.debugger.sendCommand = async () => ({ body: '非 JSON 测试响应', base64Encoded: false })
  await job.listener({}, 'Network.loadingFinished', { requestId: 'invalid', encodedDataLength: 20 })
  assert.equal(job.diagnostics.failedResponses, 1)
  await state.observer.close(state.owner, id)
})

test('日志返回拒绝的 Promise 不产生未处理拒绝，默认日志不调用控制台', async () => {
  const state = fixture(); const { id } = await state.observer.open(state.owner, state.input)
  const job = state.observer.get(state.owner, id)
  const originalInfo = console.info; const originalWarn = console.warn
  try {
    console.info = console.warn = () => { throw new Error('不应写入继承管道') }
    state.observer.log('info', '仅桥接诊断', {})
    state.observer.logger = { info: async () => { throw Object.assign(new Error('异步日志测试失败'), { code: 'EPIPE' }) } }
    state.contents.debugger.sendCommand = async () => ({ body: '{}', base64Encoded: false })
    await job.listener({}, 'Network.responseReceived', { requestId: 'async-log', type: 'Fetch', response: { url: 'https://example.com/auth_data', status: 200 } })
    await job.listener({}, 'Network.loadingFinished', { requestId: 'async-log', encodedDataLength: 2 })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(job.diagnostics.parsedResponses, 1)
    assert.equal(job.diagnostics.failedResponses, 0)
  } finally { console.info = originalInfo; console.warn = originalWarn; await state.observer.close(state.owner, id) }
})

test('页面加载完成后再采集并加密，保留安全属性且不修改本机 Cookie', async () => {
  const state = fixture(); let loading = true; let flushed = false; let reads = 0
  const cookie = { name: 'test-cookie', value: 'test-secret', domain: '.example.com', path: '/', httpOnly: true, secure: true, sameParty: true, sameSite: 'lax', hostOnly: false, expirationDate: 2000000000 }
  state.contents.isLoading = () => loading
  state.contents.session.cookies.flushStore = async () => { flushed = true }
  state.contents.session.cookies.get = async () => { reads++; assert(!loading); assert(flushed); return [cookie, { name: 'other', value: 'excluded', domain: 'other.example' }] }
  const { id } = await state.observer.open(state.owner, state.input)
  try {
    const capturing = state.observer.capture(state.owner, { id })
    assert.equal(reads, 0)
    loading = false
    const envelope = await capturing
    const key = crypto.privateDecrypt({ key: state.privateKey, oaepHash: 'sha256' }, Buffer.from(envelope.wrappedKey, 'base64'))
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
    decipher.setAAD(Buffer.from(state.input.operationId)); decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
    const payload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString())
    assert.deepEqual(payload.cookies, [cookie, { name: 'other', value: 'excluded', domain: 'other.example' }])
    assert.equal(cookie.httpOnly, true); assert.equal(cookie.secure, true)
  } finally { await state.observer.close(state.owner, id) }
})

test('等待加载期间取消授权，不采集 Cookie', async () => {
  const state = fixture(); state.contents.isLoading = () => true
  state.contents.session.cookies.get = async () => { assert.fail('取消后不应采集') }
  const { id } = await state.observer.open(state.owner, state.input)
  const capturing = state.observer.capture(state.owner, { id })
  await state.observer.close(state.owner, id)
  await assert.rejects(capturing, /已结束/)
})

test('页面销毁后关闭观察器不再访问已销毁的 debugger，也不会产生异步拒绝', async () => {
  const state = fixture(); const { id } = await state.observer.open(state.owner, state.input)
  state.contents.isDestroyed = () => true
  Object.defineProperty(state.contents, 'debugger', { get () { throw new Error('已销毁对象不得访问') } })
  state.contents.emit('destroyed')
  await new Promise(resolve => setImmediate(resolve))
  await state.observer.close(state.owner, id)
  assert.equal(state.observer.jobs.size, 0)
  assert.equal(state.owner.listenerCount('did-start-navigation'), 0)
})

test('账号接口核验模式在命中 URL 时提供元信息，不依赖响应正文读取成功', async () => {
  const state = fixture()
  const { id } = await state.observer.open(state.owner, { ...state.input, paths: ['/auth'], metadataOnly: true })
  state.contents.debugger.sendCommand = async () => { assert.fail('元信息模式不应读取响应正文') }
  const job = state.observer.get(state.owner, id)
  await job.listener({}, 'Network.responseReceived', { requestId: 'test', type: 'XHR', response: { url: 'https://example.com/auth', status: 200 } })
  await job.listener({}, 'Network.loadingFinished', { requestId: 'test', encodedDataLength: 9000000 })
  const result = await state.observer.read(state.owner, { id })
  assert.equal(result.responses.length, 1)
  assert.equal(result.responses[0].body, null)
  assert.equal(job.pending.size, 0)
  await state.observer.close(state.owner, id)
})

test('账号查询仅在受信内部读取当前 Session Cookie，并沿用该 Session 的网络请求', async () => {
  const state = fixture(); let requests = 0
  state.contents.getURL = () => 'https://example.com/account'
  state.contents.session.cookies.get = async () => [{ name: 'session', value: 'isolated-secret', domain: '.example.com' }, { name: 'other', value: 'excluded', domain: '.other.test' }]
  state.contents.session.fetch = async url => { requests++; assert.equal(url, 'https://example.com/account'); return new Response('账号核验响应') }
  const { id } = await state.observer.open(state.owner, state.input)
  const metadata = await state.observer.read(state.owner, { id })
  assert(!JSON.stringify(metadata).includes('isolated-secret'))
  const account = await state.observer.accountSession(state.owner, { id })
  assert.equal(account.cookies.length, 2)
  assert.equal(account.url, 'https://example.com/account')
  assert.equal((await account.request({ url: 'https://example.com/account', headers: {} })).body, '账号核验响应')
  await assert.rejects(account.request({ url: 'https://other.test/account', headers: {} }), /来源无效/)
  assert.equal(requests, 1)
  await state.observer.close(state.owner, id)
  await assert.rejects(state.observer.accountSession(state.owner, { id }), /已结束/)
})

for (const delayMs of [3000, 5000]) {
  test(`授权成功后等待 ${delayMs} 毫秒，再采集最新 Cookie 和本地存储`, async t => {
    const state = fixture()
    const { id } = await state.observer.open(state.owner, state.input)
    let current = '等待前'; let reads = 0
    state.contents.mainFrame.framesInSubtree = [{ url: 'https://example.com/', executeJavaScript: async () => { reads++; return { a: current } } }]
    state.contents.session.cookies.get = async () => { reads++; return [{ name: 'session', value: current, domain: '.example.com' }] }
    const random = t.mock.method(crypto, 'randomInt', (min, max) => { assert.equal(min, 3000); assert.equal(max, 5001); return delayMs })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const capturing = state.observer.capture(state.owner, { id, identity: { platformUserId: 'test-only' } }, { platform: { accountInfo: true } })
      t.mock.timers.tick(delayMs - 1)
      await Promise.resolve()
      assert.equal(reads, 0)
      current = '等待后'
      t.mock.timers.tick(1)
      const envelope = await capturing
      const key = crypto.privateDecrypt({ key: state.privateKey, oaepHash: 'sha256' }, Buffer.from(envelope.wrappedKey, 'base64'))
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
      decipher.setAAD(Buffer.from(state.input.operationId)); decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
      const snapshot = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'))
      assert.equal(snapshot.cookies[0].value, '等待后')
      assert.equal(snapshot.storage['https://example.com'].a, '等待后')
      assert.equal(random.mock.callCount(), 1)
    } finally { await state.observer.close(state.owner, id) }
  })
}

for (const cancel of ['关闭观察', '取消任务']) {
  test(`随机延时期间${cancel}，不采集 Cookie 和本地存储`, async t => {
    const state = fixture()
    const { id } = await state.observer.open(state.owner, state.input)
    const controller = new AbortController()
    state.contents.mainFrame.framesInSubtree = [{ url: 'https://example.com/', executeJavaScript: async () => assert.fail('取消后不应读取本地存储') }]
    state.contents.session.cookies.get = async () => assert.fail('取消后不应读取 Cookie')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const capturing = state.observer.capture(state.owner, { id, identity: { platformUserId: 'test-only' } }, { platform: { accountInfo: true }, signal: controller.signal })
      const rejected = assert.rejects(capturing)
      if (cancel === '关闭观察') await state.observer.close(state.owner, id)
      else controller.abort()
      t.mock.timers.tick(5000)
      await rejected
    } finally { await state.observer.close(state.owner, id) }
  })
}

test('Cookie 账号核验完成后采集不被平台无关页面资源长期阻塞', async () => {
  const state = fixture(); state.contents.isLoading = () => true
  const { id } = await state.observer.open(state.owner, state.input)
  const captured = await state.observer.capture(state.owner, { id, identity: { platformUserId: 'verified-test' } }, { platform: { accountInfo: true }, packageVersion: 'test' })
  assert(captured.ciphertext)
  await state.observer.close(state.owner, id)
})
