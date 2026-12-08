const test = require('node:test')
const assert = require('node:assert/strict')
const { validateSessionSnapshot } = require('../session-restore')
const snapshot = () => ({ format: 'desktop-session-v1', origins: ['https://creator.example.com'], cookies: [{ domain: 'creator.example.com', name: 'session', value: 'isolated-test', hostOnly: true, path: '/account', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 2000000000 }], storage: { 'https://creator.example.com': { token: 'isolated-test-token' } }, version: 'account-test:2' })
test('会话恢复按 domain 前导点保留Cookie范围且不扩大hostOnly', () => {
  const normalized = validateSessionSnapshot(snapshot()); const cookie = normalized.cookies[0]
  assert.equal(cookie.domain, undefined); assert.equal(cookie.url, 'https://creator.example.com/account')
  assert.equal(cookie.httpOnly, true); assert.equal(cookie.secure, true); assert.equal(cookie.sameSite, 'lax'); assert.equal(cookie.expirationDate, 2000000000)
  const domainCookie = snapshot(); domainCookie.cookies[0].domain = '.example.com'; domainCookie.cookies[0].hostOnly = true
  domainCookie.origins = ['https://creator.example.com']
  const domain = validateSessionSnapshot(domainCookie).cookies[0]
  assert.equal(domain.domain, '.example.com', '前导点必须保留为 desktop 相同的 Domain Cookie')
  const hostOnlyCookie = snapshot(); hostOnlyCookie.cookies[0].hostOnly = false
  assert.equal(validateSessionSnapshot(hostOnlyCookie).cookies[0].domain, undefined, '无前导点时即使字段冲突也不能扩大到子域')
  assert.equal(normalized.version, 'account-test:2')
})
test('旧版会话安全属性丢失时补足 SameSite 与前缀约束', () => {
  for (const attributes of [{ sameSite: 'no_restriction' }, { name: '__Secure-session' }, { name: '__Host-session' }, { name: '__Http-session' }, { name: '__Host-Http-session' }]) {
    const value = snapshot(); Object.assign(value.cookies[0], { secure: false, httpOnly: false, path: '/' }, attributes)
    const cookie = validateSessionSnapshot(value).cookies[0]
    assert.equal(cookie.secure, true)
    assert.equal(cookie.httpOnly, /Http-/.test(cookie.name))
    assert.equal(cookie.domain, undefined)
  }
})

test('哔哩会话恢复保留共享域及登录子域隔离，并恢复其他域 Cookie', () => {
  const value = {
    format: 'desktop-session-v1', version: 'bilibili-account:2',
    origins: ['https://member.bilibili.com', 'https://passport.bilibili.com', 'https://api.bilibili.com', 'https://www.bilibili.com'],
    cookies: [
      { name: 'SESSDATA', value: 'test-only', domain: '.bilibili.com', path: '/', secure: true, httpOnly: true },
      { name: 'bili_jct', value: 'test-only', domain: '.bilibili.com', path: '/', secure: true },
      { name: 'login-state', value: 'test-only', domain: 'passport.bilibili.com', path: '/', secure: true, httpOnly: true }
    ], storage: {}
  }
  const normalized = validateSessionSnapshot(value)
  assert.equal(normalized.cookies[0].domain, '.bilibili.com')
  assert.equal(normalized.cookies[0].httpOnly, true)
  assert.equal(normalized.cookies[1].domain, '.bilibili.com')
  assert.equal(normalized.cookies[2].domain, undefined)
  assert.equal(normalized.cookies[2].url, 'https://passport.bilibili.com/')
  for (const domain of ['.bilibili.com.other.test', '.notbilibili.com']) {
    assert.equal(validateSessionSnapshot({ ...value, cookies: [{ ...value.cookies[0], domain }] }).cookies[0].domain, domain)
  }
})

test('非法来源、Cookie域名格式、非法字段与超大快照均拒绝', () => {
  for (const mutate of [value => { value.origins = ['http://creator.example.com'] }, value => { value.cookies[0].domain = 'invalid/domain' }, value => { value.cookies[0].partitionKey = { topLevelSite: 'https://example.com' } }, value => { value.cookies[0].path = 'account' }, value => { value.storage['https://other.example'] = { token: 'test' } }, value => { value.storage['https://creator.example.com'].token = {} }, value => { value.version = -1 }, value => { value.cookies[0].value = 'a\r\nb' }, value => { value.storage['https://creator.example.com'].large = 'a'.repeat(300000) }]) {
    const value = snapshot(); mutate(value); assert.throws(() => validateSessionSnapshot(value), /恢复已阻止/)
  }
})

test('包含空名称或匿名 Cookie 时安全跳过并正常恢复其他有效 Cookie', () => {
  const value = snapshot()
  value.cookies.unshift({ name: '', value: 'anonymous', domain: 'creator.example.com', path: '/' })
  value.cookies.push({ name: '   ', value: 'blank', domain: 'creator.example.com', path: '/' })
  const normalized = validateSessionSnapshot(value)
  assert.equal(normalized.cookies.length, 1)
  assert.equal(normalized.cookies[0].name, 'session')
})

// 写入链路只使用明确的测试凭据，覆盖失败仍打开账号并提示恢复不完整。
test('HttpOnly 覆盖冲突通过宿主通道重写并读回确认', async () => {
  const { restoreSessionSnapshot } = require('../session-restore')
  const cookie = validateSessionSnapshot(snapshot()).cookies[0]
  cookie.httpOnly = false; cookie.secure = false; cookie.sameSite = 'unspecified'
  let saved = []; let attached = false; let calls = 0
  const contents = {
    getURL: () => 'about:blank', isDestroyed: () => false,
    session: { cookies: {
      set: async () => { throw new Error('EXCLUDE_OVERWRITE_HTTP_ONLY') },
      get: async () => saved,
      flushStore: async () => {}
    } },
    debugger: {
      isAttached: () => attached, attach: () => { attached = true }, detach: () => { attached = false },
      sendCommand: async (method, params) => {
        calls++; assert.equal(method, 'Network.setCookie'); assert.equal(params.httpOnly, false)
        assert.equal(new URL(params.url).protocol, 'http:')
        assert.equal(params.expires, cookie.expirationDate); assert.equal(params.sameSite, undefined)
        saved = [{ ...cookie, domain: new URL(cookie.url).hostname }]
        return { success: true }
      }
    }
  }
  await restoreSessionSnapshot(contents, { cookies: [cookie], storage: {} })
  assert.equal(calls, 1); assert.equal(attached, false)
})

test('写入拒绝或读回不一致时仍打开账号并返回警告', async () => {
  const { restoreSessionSnapshot } = require('../session-restore')
  const cookie = validateSessionSnapshot(snapshot()).cookies[0]
  for (const reject of [true, false]) {
    const contents = { getURL: () => 'about:blank', session: { cookies: {
      set: async () => { if (reject) throw new Error('EXCLUDE_FAILURE_TO_STORE') },
      get: async () => [], flushStore: async () => {}
    } } }
    const result = await restoreSessionSnapshot(contents, { cookies: [cookie], storage: {} })
    assert.match(result.warning, /部分登录信息未能恢复/)
    await result.verify()
  }
})


test('单条失败不影响后续写入且恢复标记不能记录为全部完成', async () => {
  const fs = require('node:fs/promises'); const path = require('node:path')
  const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'cookie-partial-test-'))
  const marker = path.join(directory, 'session-restore-version.json')
  await fs.writeFile(marker, JSON.stringify({ version: 7, complete: true }))
  const cookie = validateSessionSnapshot(snapshot()).cookies[0]
  const second = { ...cookie, name: 'second' }; const saved = []; let writes = 0
  const contents = { getURL: () => 'about:blank', session: { cookies: {
    set: async value => { writes++; if (value.name === cookie.name) throw new Error('EXCLUDE_FAILURE_TO_STORE'); saved.push({ ...value, domain: new URL(value.url).hostname }) },
    get: async () => saved, flushStore: async () => {}
  } } }
  const result = await require('../session-restore').restoreSessionSnapshot(contents, { version: 7, cookies: [cookie, second], storage: {} }, { dataDir: directory })
  await result.verify()
  assert.equal(writes, 2); assert.equal(saved[0].name, 'second')
  assert.equal(JSON.parse(await fs.readFile(marker, 'utf8')).complete, false)
  assert.match(result.warning, /部分登录信息未能恢复/)
})
