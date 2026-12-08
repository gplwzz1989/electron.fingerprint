const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { ProfileValidationError } = require('../profile-store')
const { MediaClientError } = require('../media-publish-host')

function fixture (currentIdentity = '123456', platformKey = 'wechat') {
  const messages = []
  let queries = 0
  const bilibili = platformKey === 'bilibili'
  const x = platformKey === 'x'
  const douyin = platformKey === 'douyin'
  const origin = x ? 'https://x.com' : bilibili ? 'https://member.bilibili.com' : douyin ? 'https://creator.douyin.com' : 'https://mp.weixin.qq.com'
  const loginPath = x ? '/home' : bilibili ? '/platform/home' : douyin ? '/creator-micro/home' : '/cgi-bin/home?token=654321'
  const cookieDomain = x ? '.x.com' : bilibili ? '.bilibili.com' : douyin ? '.douyin.com' : '.weixin.qq.com'
  const storageKeys = douyin ? ['security-sdk/s_sdk_cert_key', 'security-sdk/s_sdk_sign_data_key/web_protect'] : []
  const tab = { id: 'test-tab', authType: 'platform', authConfig: { accountId: 'test-account', platformKey, expectedUserId: '123456', detectedIdentity: { platformUserId: '123456', name: '旧资料', avatar: '' } } }
  const contents = {
    isDestroyed: () => false, getURL: () => origin + loginPath,
    session: { cookies: { flushStore: async () => {}, get: async () => [{ name: 'session', value: 'test-only', domain: cookieDomain }, { name: 'other', value: 'excluded', domain: 'other.test' }] } },
    executeJavaScript: async source => source.includes('const response = await fetch') ? { status: 200, url: 'https://mp.weixin.qq.com/cgi-bin/home?token=654321', body: '隔离测试官方响应' } : { 'https://other.test': { key: 'excluded' } }
  }
  tab.view = { webContents: contents }
  const sandbox = {
    URL, ProfileValidationError, MediaClientError, path, process, sessionObserver: null,
    tabBrowser: { getTab: () => tab, notify () {} },
    platformRuntime: {
      load: async () => ({ runtime: { catalog: [{ key: platformKey, url: origin, origins: [origin], storageKeys, ...(douyin ? { useObservedIdentity: true, identityRequest: '/web/api/media/user/info' } : {}), ...(bilibili || x || douyin ? { accountInfo: true } : { documentPaths: ['/cgi-bin/home'], identityRequest: '/cgi-bin/loginpage?url=%2Fcgi-bin%2Fhome' }) }] }, rpa: { identity: (_key, body) => body?.user?.uid ? { platformUserId: body.user.uid, name: '页面当前账号', avatar: '' } : currentIdentity ? { platformUserId: currentIdentity, name: '最新资料', avatar: '' } : null } }),
      getAccountInfo: async input => { queries++; assert.equal(input.platformKey, platformKey); assert.equal(input.contents, contents); return currentIdentity ? { ok: true, identity: { platformUserId: currentIdentity, name: x ? '最新 X 资料' : '最新哔哩资料', avatar: '' } } : { ok: false, error: '平台登录已失效，请重新授权。' } }
    },
    dashboardView: { webContents: { isDestroyed: () => false, send: (channel, payload) => messages.push({ channel, payload }) } }, dashboardWindow: null
  }
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8')
  vm.runInNewContext(source.slice(source.indexOf('  async function saveTabAuth ('), source.indexOf("  handle('tabs:save-auth',")), sandbox)
  return { save: sandbox.saveTabAuth, messages, tab, contents, storageKeys, queries: () => queries }
}

test('已有账号保存前重新核验身份，完整采集 Cookie 并返回最新资料', async () => {
  const state = fixture()
  const result = await state.save('test-tab', true)
  assert.equal(result.ok, true)
  assert.equal(result.data.manual, true)
  assert.equal(result.data.identity.name, '最新资料')
  assert.equal(result.data.cookies.length, 2)
  assert.equal(Object.values(result.data.storage).flatMap(values => Object.keys(values)).length, 0)
  assert(!JSON.stringify(result.data.storage).includes('excluded'))
  assert.equal(state.messages.length, 1)
  assert.equal(state.tab.saving, false)
})

test('切换账号、登录失效及离开平台时，不能沿用旧身份推送会话', async () => {
  for (const identity of ['654321', '']) {
    const state = fixture(identity)
    await assert.rejects(state.save('test-tab', true), /账号不一致|尚未确认/)
    assert.equal(state.messages.length, 0)
    assert.equal(state.tab.saving, false)
  }
  const state = fixture(); state.contents.getURL = () => 'https://other.test/'
  await assert.rejects(state.save('test-tab', true), /返回账号所属平台/)
  assert.equal(state.messages.length, 0)
})

test('哔哩账号保存使用能力包重新核验，失效或切换 UID 时拒绝沿用缓存身份', async () => {
  const state = fixture('123456', 'bilibili')
  const result = await state.save('test-tab', true)
  assert.equal(state.queries(), 1)
  assert.equal(result.data.platformKey, 'bilibili')
  assert.equal(result.data.identity.name, '最新哔哩资料')
  assert.equal(result.data.cookies.length, 2)
  assert.equal(result.data.cookies[0].domain, '.bilibili.com')
  assert.equal(state.messages.length, 1)
  for (const id of ['654321', '']) {
    const rejected = fixture(id, 'bilibili')
    await assert.rejects(rejected.save('test-tab', true), /账号不一致|平台登录已失效/)
    assert.equal(rejected.queries(), 1)
    assert.equal(rejected.messages.length, 0)
  }
})

test('X 已授权标签自动保存只推送当前 UID 匹配的会话', async () => {
  const same = fixture('123456', 'x')
  const switched = fixture('654321', 'x')
  const expired = fixture('', 'x')
  const [saved, differentAccount, missingSession] = await Promise.all([
    same.save('test-tab'), switched.save('test-tab'), expired.save('test-tab')
  ])
  assert.equal(saved.ok, true)
  assert.equal(saved.data.identity.name, '最新 X 资料')
  assert.deepEqual(Array.from(saved.data.cookies, item => item.domain), ['.x.com', 'other.test'])
  assert.equal(same.messages.length, 1)
  assert.equal(differentAccount, null)
  assert.equal(missingSession, null)
  assert.equal(switched.messages.length, 0)
  assert.equal(expired.messages.length, 0)
})

test('手动保存抖音重新授权核对原 UID，并在缺少发布凭据时回传同一授权操作', async () => {
  for (const id of ['123456', '654321']) {
    const state = fixture(id, 'douyin')
    state.tab.authConfig = { accountId: 'test-account', task: { id: 'test-reauthorize', mode: 'reauthorize', platformKey: 'douyin', expectedUserId: '123456' } }
    assert.equal(await state.save('test-tab'), null)
    state.contents.executeJavaScript = async () => ({})
    if (id !== '123456') {
      await assert.rejects(state.save('test-tab', true), /账号不一致/)
      assert.equal(state.messages.length, 0)
      continue
    }
    const result = await state.save('test-tab', true)
    assert.equal(result.data.type, 'platform')
    assert.equal(result.data.accountId, 'test-account')
    assert.equal(result.data.operationId, 'test-reauthorize')
    assert.equal(result.data.platform.key, 'douyin')
    assert.equal(result.data.outcome, 'valid')
    assert.equal(Object.keys(result.data.storage).length, 0)
    assert.equal(state.messages.length, 1)
  }
})

test('手动保存的抖音会话请求未确认身份时，仍可使用同源页面的官方身份响应', async () => {
  const state = fixture('', 'douyin')
  state.contents.executeJavaScript = async source => source.includes('const response = await fetch')
    ? { status: 200, url: 'https://creator.douyin.com/web/api/media/user/info', body: { user: { uid: '123456' } } }
    : {}
  const result = await state.save('test-tab', true)
  assert.equal(result.data.identity.name, '页面当前账号')
  assert.equal(state.queries(), 1)
})

test('授权保存错误使用账号消息，采集期间关闭标签时静默取消', async () => {
  const state = fixture('', 'douyin')
  state.contents.executeJavaScript = async () => ({})
  await assert.rejects(state.save('test-tab', true), error => error.code === 'ACCOUNT_INFO_PENDING' && !error.message.includes('指纹配置无效'))
  let destroyed = false
  state.contents.isDestroyed = () => destroyed
  state.contents.session.cookies.flushStore = async () => { destroyed = true; throw new Error('隔离测试：页面已关闭') }
  const cancelled = await state.save('test-tab', true)
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.cancelled, true)
  assert.equal(state.messages.length, 0)
})

test('未绑定环境的第三方账号标签加载零痕迹守护脚本且不携带私有契约或桌面桥接', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../browser-tabs.js'), 'utf8')
  let preferences
  let baselineApplied = false
  const tabSession = { setPermissionRequestHandler () {}, setPermissionCheckHandler () {} }
  const sandbox = {
    normalizeUrl: value => value, randomUUID: () => 'test-tab', isPermissionAllowed: () => false,
    createChromeBaselineProfile: () => ({ id: 'chrome-baseline' }),
    applyFingerprintConfig: (_session, profile) => { baselineApplied = profile.id === 'chrome-baseline' },
    session: { fromPartition: () => tabSession }, STEALTH_PRELOAD_PATH: 'stealth-preload.js',
    WebContentsView: class {
      constructor (options) {
        preferences = options.webPreferences
        this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler () {}, loadURL: async () => {} })
      }
    }
  }
  const start = source.indexOf('  async openOrdinary (')
  const end = source.indexOf('  async createManaged (', start)
  vm.runInNewContext('class TestBrowser { ' + source.slice(start, end) + ' }; globalThis.TestBrowser = TestBrowser', sandbox)
  const browser = Object.assign(new sandbox.TestBrowser(), { tabs: new Map(), ensureWindow: async () => {}, onSessionCreated () {}, trackTabIcon () {}, bindShortcuts () {}, bindAccountWindowOpen () {}, select () {}, notify () {} })
  await browser.openOrdinary('https://weibo.com/', { kind: 'managed', authType: 'platform' })
  assert.equal(preferences.preload, 'stealth-preload.js')
  assert.equal(preferences.additionalArguments, undefined)
  assert.equal(baselineApplied, true)
  assert.equal(browser.tabs.get('test-tab').authType, 'platform')
})

test('授权基线警告仅显示在当前标签，加载时保留，切换到其他标签或首页时隐藏', () => {
  const source = fs.readFileSync(path.join(__dirname, '../browser-shell.js'), 'utf8')
  function node () {
    return {
      dataset: {}, style: {}, children: [], hidden: true, value: '',
      classList: { toggle () {} }, setAttribute () {},
      append (child) { this.children.push(child) }, replaceChildren () { this.children = [] }
    }
  }
  const nodes = new Map()
  const getNode = selector => { if (!nodes.has(selector)) nodes.set(selector, node()); return nodes.get(selector) }
  const timers = new Map()
  let sequence = 0
  const sandbox = {
    document: { getElementById: getNode, querySelector: getNode, createElement: node },
    state: { tabs: [], activeId: null, home: {} }, draggingId: null, editing: false,
    address: node(), list: node(), pinned: node(), symbols: {}, updateLayout () {}, URL,
    clearTimeout: id => timers.delete(id), setTimeout: callback => { timers.set(++sequence, callback); return sequence }
  }
  vm.runInNewContext('let errorTimer; ' + source.slice(source.indexOf('  function showError ('), source.indexOf("  document.addEventListener('click',")), sandbox)
  const warning = '浏览器基础兼容配置未能完整应用，当前授权页面将继续加载。'
  const tabs = [{ id: 'authorization', kind: 'managed', authType: 'platform', url: 'https://om.qq.com/', warning }, { id: 'other', kind: 'ordinary', url: 'https://example.com/', warning: '其他标签原有警告' }]
  sandbox.render({ activeId: 'authorization', tabs })
  assert.equal(getNode('authorization-warning').textContent, warning)
  assert.equal(getNode('authorization-warning').hidden, false)
  assert.equal(getNode('error').hidden, true, '授权警告不能占用普通错误提示')
  assert.equal(timers.size, 0, '指纹警告不应被普通错误提示的计时器清除')
  sandbox.render({ activeId: 'authorization', tabs: tabs.map(tab => ({ ...tab, loading: true })) })
  assert.equal(getNode('authorization-warning').hidden, false)
  sandbox.render({ activeId: 'other', tabs })
  assert.equal(getNode('authorization-warning').hidden, true, '不能展示普通标签原有的 warning')
  for (const bound of [{ environmentId: 'environment' }, { ownerEnvironmentId: 'environment' }, { hasFingerprint: true }]) {
    sandbox.render({ activeId: 'authorization', tabs: [{ ...tabs[0], ...bound }] })
    assert.equal(getNode('authorization-warning').hidden, true, '不能展示环境标签原有的 warning')
  }
  sandbox.render({ activeId: 'authorization', tabs })
  assert.equal(getNode('authorization-warning').hidden, false)
  sandbox.showError('网页加载失败')
  assert.equal(getNode('error').hidden, false)
  const timer = [...timers.values()][0]
  sandbox.render({ activeId: 'other', tabs })
  assert.equal(getNode('authorization-warning').hidden, true)
  assert.equal(getNode('error').hidden, false, '普通错误仍保持原有的切换标签行为')
  assert.equal([...timers.values()][0], timer, '切换标签不应取消普通错误的六秒计时器')
  timers.clear(); timer()
  assert.equal(getNode('error').hidden, true)
  sandbox.render({ activeId: 'authorization', tabs })
  assert.equal(getNode('authorization-warning').hidden, false)
  sandbox.render({ activeId: null, tabs, home: {} })
  assert.equal(getNode('authorization-warning').hidden, true)
})
