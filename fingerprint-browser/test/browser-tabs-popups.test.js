const assert = require('node:assert/strict')
const EventEmitter = require('node:events')
const Module = require('node:module')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

// 1. Mock electron/main 模块
class MockWebContents extends EventEmitter {
  constructor () {
    super()
    this.session = mockSessionInstance
    this.windowOpenHandler = null
    this.loadedUrls = []
    this.navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false
    }
  }

  setWindowOpenHandler (handler) {
    this.windowOpenHandler = handler
  }

  getUserAgent () {
    return 'MockChrome/138.0.0.0'
  }

  getURL () {
    return this.loadedUrls[this.loadedUrls.length - 1] || 'about:blank'
  }

  async loadURL (url) {
    this.loadedUrls.push(url)
  }

  send () {}
  focus () {}
  close () {}
  isDestroyed () {
    return false
  }
}

class MockBrowserWindow extends EventEmitter {
  constructor (options = {}) {
    super()
    this.options = options
    this.webContents = options.webContents || new MockWebContents()
    this.destroyed = false
  }

  isDestroyed () {
    return this.destroyed
  }

  destroy () {
    this.destroyed = true
    this.emit('closed')
  }

  show () {}
  focus () {}
}

class MockWebContentsView {
  constructor (options = {}) {
    this.options = options
    this.webContents = new MockWebContents()
    this.bounds = { x: 0, y: 0, width: 0, height: 0 }
  }

  setBounds (bounds) {
    this.bounds = bounds
  }
}

const mockApp = new EventEmitter()

let mockSessionInstance = {
  setPermissionRequestHandler: () => {},
  setPermissionCheckHandler: () => {},
  setProxy: async () => {},
  resolveProxy: async () => 'DIRECT',
  setFingerprintConfig: () => {},
  getFingerprintCapabilities: () => ({ schemaVersion: 1, chromiumVersion: '138.0.7204.185', unicodeConfigTransport: true, webgpuAdapterBlocking: true, workerLanguageList: true }),
  cookies: {
    flushStore: async () => {}
  }
}
const fingerprintConfigs = []
mockSessionInstance.setFingerprintConfig = config => { fingerprintConfigs.push(config) }

const origModuleLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron/main') {
    return {
      app: mockApp,
      BrowserWindow: MockBrowserWindow,
      WebContentsView: MockWebContentsView,
      session: {
        fromPath: () => mockSessionInstance,
        fromPartition: () => mockSessionInstance
      }
    }
  }
  return origModuleLoad.apply(this, arguments)
}

const { TabBrowser, loadUrlWithProxyTimeout } = require('../browser-tabs')

async function run () {
  const redirect = new EventEmitter(); let loading = true
  redirect.loadURL = async () => { throw Object.assign(new Error('仅测试导航中断'), { code: 'ERR_ABORTED', errno: -3 }) }
  redirect.getURL = () => 'https://example.com/login'; redirect.isLoading = () => loading
  redirect.stop = () => {}
  const redirected = loadUrlWithProxyTimeout(redirect, 'https://example.com/start')
  await new Promise(resolve => setImmediate(resolve)); loading = false; redirect.emit('did-finish-load')
  await redirected
  assert.equal(redirect.listenerCount('did-finish-load'), 0)
  redirect.loadURL = async () => { throw Object.assign(new Error('真实网络错误不能忽略'), { code: 'ERR_CONNECTION_REFUSED' }) }
  await assert.rejects(loadUrlWithProxyTimeout(redirect, 'https://example.com/start'), /真实网络错误/)
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tab-browser-popups-test-'))
  const envDataDir = path.join(testDir, 'tab-env-1')
  await fs.mkdir(envDataDir, { recursive: true })

  const seedFingerprint = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'profiles', 'win11-cn-desktop.json'), 'utf8'))
  const mockEnv = {
    id: 'env-1',
    profileId: 'prof-1',
    profileName: '测试环境',
    creationUrl: 'https://x.com',
    profileRevision: 1,
    dataDir: envDataDir,
    status: 'closed',
    proxy: { mode: 'direct' },
    fingerprint: seedFingerprint
  }

  const mockEnvRepo = {
    get: id => (id === mockEnv.id ? mockEnv : null),
    update: async (_id, patch) => Object.assign(mockEnv, patch),
    waitForWrites: async () => {}
  }

  const mockHostWindow = {
    isDestroyed: () => false,
    getContentSize: () => [1200, 800],
    contentView: {
      children: [],
      addChildView (v) { this.children.push(v) },
      removeChildView (v) {
        const i = this.children.indexOf(v)
        if (i !== -1) this.children.splice(i, 1)
      }
    },
    webContents: new MockWebContents(),
    on: () => {},
    show: () => {},
    focus: () => {}
  }

  const tabBrowser = new TabBrowser(testDir, mockEnvRepo, {
    getWindow: () => mockHostWindow
  })

  const ordinaryResult = await tabBrowser.openOrdinary('https://accounts.google.com/')
  const ordinaryTab = tabBrowser.getTab(ordinaryResult.tabId)
  assert.equal(ordinaryTab.view.options.webPreferences.preload, path.join(__dirname, '..', 'stealth-preload.js'), '普通第三方网页必须加载零痕迹守护脚本')
  assert.equal(ordinaryTab.view.options.webPreferences.additionalArguments, undefined, '普通第三方网页不得携带私有契约参数')
  assert.equal(fingerprintConfigs.at(-1)?.id, 'chrome-baseline', '无显式指纹时必须应用 Chrome 基线身份')
  assert.equal(fingerprintConfigs.at(-1)?.modules.ua, true)
  assert.equal(fingerprintConfigs.at(-1)?.modules.clientHints, true)
  assert.equal(fingerprintConfigs.at(-1)?.modules.canvas, false)
  await tabBrowser.close(ordinaryResult.tabId)

  // 未绑定环境的授权：基线异常只警告，仍加载页面；其他标签和已绑定环境保持严格校验。
  const originalSession = mockSessionInstance
  for (const failure of [
    { setFingerprintConfig: undefined },
    { setFingerprintConfig () { throw new Error('测试：基线配置不可用') } },
    { getFingerprintConfig () { return { id: 'existing-config' } } }
  ]) {
    mockSessionInstance = { ...originalSession, ...failure }
    const authorization = await tabBrowser.openOrdinary('https://om.qq.com/', { kind: 'managed', authType: 'platform' })
    const authorizationTab = tabBrowser.getTab(authorization.tabId)
    assert.deepEqual(authorizationTab.view.webContents.loadedUrls, ['https://om.qq.com/'])
    assert.equal(authorizationTab.error, '')
    assert.match(authorizationTab.warning, /当前授权页面将继续加载/)
    assert.equal(tabBrowser.snapshot().tabs.find(entry => entry.id === authorization.tabId).warning, authorizationTab.warning)
    authorizationTab.view.webContents.emit('did-start-loading')
    assert.match(authorizationTab.warning, /当前授权页面将继续加载/, '开始加载不能清除指纹警告')
    assert.equal(authorizationTab.view.options.webPreferences.additionalArguments, undefined)
    await tabBrowser.close(authorization.tabId)
    await assert.rejects(tabBrowser.openEnvironment(mockEnv), /指纹|配置/, '已绑定指纹环境仍须中断打开')
    await assert.rejects(tabBrowser.openOrdinary('https://om.qq.com/'), /指纹|配置/, '普通浏览标签不扩大放行范围')
    await assert.rejects(tabBrowser.openOrdinary('https://om.qq.com/', { kind: 'managed', authType: 'platform', ownerEnvironmentId: mockEnv.id }), /指纹|配置/, '关联环境的授权不能放行')
    tabBrowser.tabs.set('configured-session', { environmentId: mockEnv.id, view: { webContents: { session: mockSessionInstance } } })
    await assert.rejects(tabBrowser.openOrdinary('https://om.qq.com/', { kind: 'managed', authType: 'platform', session: mockSessionInstance }), /指纹|配置/, '复用环境会话的授权不能绕过严格校验')
    tabBrowser.tabs.delete('configured-session')
    assert.equal(tabBrowser.tabs.size, 0)
  }
  mockSessionInstance = originalSession

  // 1. 打开环境标签
  const openResult = await tabBrowser.openEnvironment(mockEnv)
  assert.equal(openResult.tabId, 'env-1')

  const tab = tabBrowser.getTab('env-1')
  assert.ok(tab, '应成功获取到 tab 实例')
  assert.ok(tab.popups instanceof Set, 'tab 应当具有 popups Set 集合')

  const contents = tab.view.webContents
  assert.ok(typeof contents.windowOpenHandler === 'function', '应注册了 setWindowOpenHandler 处理函数')

  // 2. 模拟 Apple 登录等 OAuth 弹窗（disposition 为 new-window）
  const oauthResponse = contents.windowOpenHandler({
    url: 'https://appleid.apple.com/auth/authorize?client_id=test',
    disposition: 'new-window'
  })
  assert.equal(oauthResponse.action, 'allow', 'OAuth 弹窗应当被放行 (allow)')
  assert.equal(typeof oauthResponse.createWindow, 'function', '应当提供 createWindow 定制函数')

  const popupWebContents = new MockWebContents()
  const createdContents = oauthResponse.createWindow({
    webContents: popupWebContents,
    width: 600,
    height: 600
  })
  assert.equal(createdContents, popupWebContents, 'createWindow 应返回子窗口的 webContents')
  assert.equal(tab.popups.size, 1, '新创建的弹窗应登记在 tab.popups 中')

  const popupWindow = [...tab.popups][0]
  assert.equal(popupWindow.options.autoHideMenuBar, true, '弹窗应自动隐藏菜单栏')

  // 3. 模拟弹窗关闭，验证从集合自动注销
  popupWindow.destroy()
  assert.equal(tab.popups.size, 0, '弹窗关闭后应从 tab.popups 中移除')

  // 4. 模拟非法 scheme 弹窗拦截
  const dangerousResponse = contents.windowOpenHandler({
    url: 'javascript:alert(1)',
    disposition: 'new-window'
  })
  assert.equal(dangerousResponse.action, 'deny', '非 http/https 的危险 scheme 弹窗应被拒绝')

  // 5. 模拟普通链接 target="_blank" 点击（disposition 为 foreground-tab）
  contents.loadedUrls = []
  const linkResponse = contents.windowOpenHandler({
    url: 'https://x.com/explore',
    disposition: 'foreground-tab'
  })
  assert.equal(linkResponse.action, 'deny', '非弹窗打开应当返回 deny 阻止弹出新窗口')
  assert.equal(contents.loadedUrls.includes('https://x.com/explore'), true, '非弹窗打开应转为在当前标签页就地加载')

  // 有首页外壳时也必须当前页导航，不能退回创建普通标签的历史分支。
  tabBrowser.dashboardView = {}
  const count = tabBrowser.tabs.size
  for (const disposition of ['foreground-tab', 'background-tab', 'new-window', 'default', 'other']) {
    const url = 'https://x.com/explore?mode=' + disposition
    assert.equal(contents.windowOpenHandler({ url, disposition }).action, 'deny')
    assert.equal(contents.loadedUrls.at(-1), url, '普通链接和脚本新窗口都在当前标签导航')
    assert.equal(tabBrowser.tabs.size, count, '账号内链接不得增加标签')
  }
  assert.equal(contents.windowOpenHandler({ url: 'about:blank', disposition: 'new-window' }).action, 'deny', '空白窗口不能视为 OAuth')
  assert.equal(contents.windowOpenHandler({ url: 'https://example.com/news?client_id=test', disposition: 'new-window' }).action, 'deny', '普通地址不能冒充 OAuth 弹窗')
  assert.equal(contents.windowOpenHandler({ url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&redirect_uri=https://x.com&response_type=code', disposition: 'foreground-tab' }).action, 'allow', 'OAuth 的 target=_blank 也应允许弹窗')
  tabBrowser.dashboardView = null

  // 未绑定环境的平台授权、其他网站账号和受控账号标签使用同一窗口规则。
  for (const authType of ['platform', 'custom', null]) {
    const result = await tabBrowser.openOrdinary('https://example.com', { kind: 'managed', session: mockSessionInstance, authType })
    const account = tabBrowser.getTab(result.tabId)
    const page = account.view.webContents
    const total = tabBrowser.tabs.size
    if (authType) {
      assert.equal(account.view.options.webPreferences.preload, path.join(__dirname, '..', 'stealth-preload.js'), '无环境授权页必须加载零痕迹守护脚本')
      assert.equal(account.view.options.webPreferences.additionalArguments, undefined, '第三方授权页不得携带私有契约参数')
    }
    assert.equal(page.windowOpenHandler({ url: 'https://example.com/account', disposition: 'foreground-tab' }).action, 'deny')
    assert.equal(page.loadedUrls.at(-1), 'https://example.com/account')
    assert.equal(tabBrowser.tabs.size, total)
    const response = page.windowOpenHandler({ url: 'https://appleid.apple.com/auth/authorize?client_id=test', disposition: 'new-window' })
    assert.equal(response.action, 'allow')
    const popupContents = new MockWebContents()
    response.createWindow({ webContents: popupContents })
    assert.equal([...account.popups][0].options.webPreferences.session, page.session, 'OAuth 必须沿用所属账号的会话')
    if (authType) assert.equal([...account.popups][0].options.webPreferences.preload, path.join(__dirname, '..', 'stealth-preload.js'), '无环境账号的 OAuth 弹窗必须继承零痕迹守护脚本')
    await tabBrowser.close(result.tabId)
    assert.equal(account.popups.size, 0, '账号关闭时关闭 OAuth 弹窗')
  }

  // 6. 再次创建一个弹窗，验证标签页关闭时会级联销毁所有弹窗
  const secondOauth = contents.windowOpenHandler({
    url: 'https://appleid.apple.com/auth/authorize?client_id=test2',
    disposition: 'new-window'
  })
  const secondPopupContents = new MockWebContents()
  secondOauth.createWindow({ webContents: secondPopupContents })
  assert.equal(tab.popups.size, 1)

  const activePopup = [...tab.popups][0]
  assert.equal(activePopup.isDestroyed(), false)

  await tabBrowser.close('env-1')
  assert.equal(activePopup.isDestroyed(), true, '标签关闭时应级联销毁未关闭的弹窗')

  // TLS 策略在创建网页前应用，持久化会话在关闭、重开时保持锁定。
  const version = '138.0.7204.185'
  const oldChrome = Object.getOwnPropertyDescriptor(process.versions, 'chrome')
  Object.defineProperty(process.versions, 'chrome', { value: version, configurable: true })
  try {
    mockEnv.tlsFingerprint = { chromiumVersion: version, cipherSuites: [0xc02f, 0xc030] }
    await assert.rejects(tabBrowser.reopen(mockEnv.id), /重启客户端/)
    const calls = []
    mockSessionInstance = {
      ...mockSessionInstance,
      getTLSFingerprintCapabilities: () => ({ schemaVersion: 1, chromiumVersion: version, cipherOrder: 'tls1.2' }),
      setSSLConfig (config) { calls.push('tls'); assert.deepEqual(config.fingerprint, mockEnv.tlsFingerprint) },
      setFingerprintConfig () { calls.push('fingerprint') }
    }
    await tabBrowser.reopen(mockEnv.id)
    assert.deepEqual(calls.slice(0, 2), ['tls', 'fingerprint'], '首次请求前应先应用保存的 TLS 策略。')
    assert.equal(tabBrowser.getTab(mockEnv.id).view.webContents.loadedUrls.length, 1)
    assert.deepEqual(tabBrowser.snapshot().tabs[0].tlsFingerprint, mockEnv.tlsFingerprint)
    const repeatedTab = await tabBrowser.openPageTab(mockEnv.id, 'https://example.com/other')
    assert.equal(repeatedTab.reused, true)
    assert.equal(calls.filter(value => value === 'tls').length, 1, '同环境重复标签应复用已经锁定的 TLS 会话。')
    await tabBrowser.close(mockEnv.id)
    await tabBrowser.reopen(mockEnv.id)
    assert.equal(calls.filter(value => value === 'tls').length, 1, '重开相同会话不能重复设置 TLS。')
    await tabBrowser.close(mockEnv.id)
    mockEnv.tlsFingerprint = { ...mockEnv.tlsFingerprint, cipherSuites: [0xc030] }
    await assert.rejects(tabBrowser.reopen(mockEnv.id), /重启客户端/)
    assert.equal(tabBrowser.tabs.size, 0, '策略不匹配时不能创建网页。')
    mockSessionInstance = { ...mockSessionInstance, getTLSFingerprintCapabilities: undefined }
    const fallbackTab = await tabBrowser.reopen(mockEnv.id)
    assert.match(fallbackTab.warning, /缺少 TLS 指纹策略接口/)
    assert.equal(tabBrowser.tabs.size, 1, '运行时不支持 TLS 策略时应优雅降级打开标签页并提示警告。')
    await tabBrowser.close(mockEnv.id)
    assert.equal(calls.filter(value => value === 'tls').length, 1)
  } finally {
    if (oldChrome) Object.defineProperty(process.versions, 'chrome', oldChrome)
    else delete process.versions.chrome
  }

  // 临时目录保留用于失败诊断，避免永久删除测试资料。
  console.log('OAuth 弹窗分流与生命周期管理自检通过。')
}

void (async () => {
  const previousChrome = Object.getOwnPropertyDescriptor(process.versions, 'chrome')
  Object.defineProperty(process.versions, 'chrome', { value: '138.0.7204.185', configurable: true })
  try { await run() } catch (err) {
    console.error('测试失败:', err)
    process.exitCode = 1
  } finally {
    if (previousChrome) Object.defineProperty(process.versions, 'chrome', previousChrome)
    else delete process.versions.chrome
  }
})()
