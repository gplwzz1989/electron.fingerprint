'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const EventEmitter = require('node:events')
const Module = require('node:module')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

class MockWebContents extends EventEmitter {
  constructor () {
    super()
    this.session = mockSessionInstance
    this.windowOpenHandler = null
    this.loadedUrls = []
    this.closed = false
    this.focused = 0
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
  focus () { this.focused++ }
  stop () {}
  close () { this.closed = true }
  isDestroyed () { return this.closed }
  isLoading () { return false }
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

class MockBrowserWindow extends EventEmitter {
  constructor (options = {}) {
    super()
    this.options = options
    this.webContents = options.webContents || new MockWebContents()
    this.destroyed = false
    this.showCalls = 0
    this.focusCalls = 0
    this.contentView = {
      children: [],
      addChildView: (view) => {
        if (!this.contentView.children.includes(view)) this.contentView.children.push(view)
      },
      removeChildView: (view) => {
        this.contentView.children = this.contentView.children.filter(item => item !== view)
      }
    }
  }

  isDestroyed () { return this.destroyed }
  isMaximized () { return false }
  getContentSize () { return [1200, 800] }
  show () { this.showCalls++ }
  focus () { this.focusCalls++ }
}

const mockSessionInstance = {
  setPermissionRequestHandler: () => {},
  setPermissionCheckHandler: () => {},
  setProxy: async () => {},
  resolveProxy: async () => 'DIRECT',
  setFingerprintConfig: () => {},
  getFingerprintCapabilities: () => ({ schemaVersion: 1, chromiumVersion: '138.0.7204.185', unicodeConfigTransport: true, webgpuAdapterBlocking: true, workerLanguageList: true }),
  cookies: { flushStore: async () => {} }
}

const origModuleLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron/main') {
    return {
      app: new EventEmitter(),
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

const { TabBrowser } = require('../browser-tabs')
const { TabCapabilities } = require('../tab-capabilities')

test('background=true 创建的标签完全隐藏、不切换前台且在页面加载完成后按 autoclose_time(秒) 自动销毁', async () => {
  const prevChrome = Object.getOwnPropertyDescriptor(process.versions, 'chrome')
  Object.defineProperty(process.versions, 'chrome', { value: '138.0.7204.185', configurable: true })
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-autoclose-test-'))
  try {
    const seedFingerprint = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'profiles', 'win11-cn-desktop.json'), 'utf8'))
    const envDataDir = path.join(testDir, 'env-1')
    await fs.mkdir(envDataDir, { recursive: true })
    const mockEnv = {
      id: 'env-1',
      profileId: 'prof-1',
      profileName: '后台环境',
      creationUrl: 'https://example.com/env',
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

    const hostWindow = new MockBrowserWindow()
    const registry = new TabCapabilities()
    const tabBrowser = new TabBrowser(testDir, mockEnvRepo, {
      getWindow: () => hostWindow,
      capabilityRegistry: registry
    })
    tabBrowser.attachWindow(hostWindow)

    // 先打开一个可见前台标签
    const fgRes = await tabBrowser.openOrdinary('https://example.com/fg')
    assert.equal(tabBrowser.activeId, fgRes.tabId)
    assert.equal(hostWindow.contentView.children.length, 1)

    // 创建一个 background=true 且 autoclose_time=0.12s 的后台 WebView（加载未完成前不应开始倒计时）
    const bgRes = await tabBrowser.createManaged({
      url: 'https://example.com/bg',
      background: true,
      autoclose_time: 0.12
    })
    assert.ok(bgRes.tabId)
    assert.equal(tabBrowser.activeId, fgRes.tabId, '后台创建不得抢占当前 activeId')
    assert.equal(hostWindow.contentView.children.length, 1, '后台 WebView 不得挂载到窗口视图中')

    const bgTab = tabBrowser.getTab(bgRes.tabId)
    assert.equal(bgTab.background, true)
    assert.equal(bgTab.autoCloseStarted, false, '页面未触发 did-finish-load 前不得启动倒计时')

    const snap = tabBrowser.snapshot()
    const bgSnap = snap.tabs.find(t => t.id === bgRes.tabId)
    assert.ok(bgSnap, '接口 snapshot().tabs 应保留后台 tabId')
    assert.equal(bgSnap.background, true, 'snapshot 应标记 background: true 供顶部标签栏过滤隐藏')

    // 等待超过 150ms 验证未完成加载前仍未关闭
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.ok(tabBrowser.tabs.has(bgRes.tabId), '未触发加载完成前不得提前销毁')

    // 触发页面加载完成，开始 0.12s 倒计时
    bgTab.view.webContents.emit('did-finish-load')
    assert.equal(bgTab.autoCloseStarted, true)

    await new Promise(resolve => setTimeout(resolve, 220))
    assert.equal(tabBrowser.tabs.has(bgRes.tabId), false, '页面加载完成倒计时结束后应自动关闭销毁')
    assert.equal(bgTab.view.webContents.closed, true, 'WebContents 必须被关闭释放')
    assert.equal(tabBrowser.activeId, fgRes.tabId, '后台标签自动销毁不得影响当前前台标签')

    // 验证当 background=false 时，autoclose_time 不生效
    const fgAutoRes = await tabBrowser.openOrdinary('https://example.com/fg2', {
      background: false,
      autoclose_time: 0.05
    })
    const fgAutoTab = tabBrowser.getTab(fgAutoRes.tabId)
    fgAutoTab.view.webContents.emit('did-finish-load')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.ok(tabBrowser.tabs.has(fgAutoRes.tabId), 'background 为 false 时 autoclose_time 不得生效')

    // 验证关闭最后一个可见标签时，不会把剩余的后台隐藏标签切到前台
    const bgOnlyRes = await tabBrowser.openPage(mockEnv, 'bg-env-tab', 'https://example.com/bg-env', {}, undefined, {
      background: true,
      autoclose_time: 5
    })
    assert.equal(tabBrowser.activeId, fgAutoRes.tabId)
    await tabBrowser.close(fgAutoRes.tabId)
    await tabBrowser.close(fgRes.tabId)
    assert.equal(tabBrowser.activeId, null, '关闭全部可见标签后不应选中后台隐藏标签')
    assert.ok(tabBrowser.tabs.has(bgOnlyRes.tabId), '后台隐藏标签仍应保留在接口中直至倒计时或手动关闭')
    await tabBrowser.close(bgOnlyRes.tabId)

    // 验证 browser-shell.js 过滤 background 标签，不渲染到顶部标签栏
    const shellSource = await fs.readFile(path.join(__dirname, '..', 'browser-shell.js'), 'utf8')
    assert.match(shellSource, /!entry\?\.background/, '顶部标签栏渲染必须过滤 background 标签')
  } finally {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {})
    if (prevChrome) Object.defineProperty(process.versions, 'chrome', prevChrome)
    else delete process.versions.chrome
  }
})
