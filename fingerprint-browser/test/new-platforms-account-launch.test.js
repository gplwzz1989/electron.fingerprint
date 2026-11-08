const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { EnvironmentRepository } = require('../environment-repository')
const { createProfileRecord, ProfileValidationError } = require('../profile-store')
const { validateSessionSnapshot } = require('../session-restore')
const { PlatformRuntime } = require('../platform-runtime')

const runtimeDir = path.resolve(__dirname, '../dist/dev/fingerprint-browser-win-x64/resources/platform-runtime')

test('六大新平台 (百家号/头条号/知乎/企鹅号/搜狐号/网易号) 能力包配置与加载完整性', async () => {
  const pr = new PlatformRuntime(runtimeDir)
  const { runtime, manifest } = await pr.load()
  assert.match(manifest.version, /^0\.4\.\d+$/)

  const expectedPlatforms = [
    { key: 'baijiahao', name: '百家号', url: 'https://baijiahao.baidu.com/builder/rc/home', origin: 'https://baijiahao.baidu.com' },
    { key: 'toutiaohao', name: '头条号', url: 'https://mp.toutiao.com/profile_v4/', origin: 'https://mp.toutiao.com' },
    { key: 'zhihu', name: '知乎', url: 'https://www.zhihu.com/creator', origin: 'https://www.zhihu.com' },
    { key: 'qiehao', name: '企鹅号', url: 'https://om.qq.com/main', origin: 'https://om.qq.com' },
    { key: 'souhuhao', name: '搜狐号', url: 'https://mp.sohu.com/mpfe/v3/main', origin: 'https://mp.sohu.com' },
    { key: 'wangyihao', name: '网易号', url: 'https://mp.163.com/index.html', origin: 'https://mp.163.com' }
  ]

  for (const exp of expectedPlatforms) {
    const item = runtime.catalog.find(p => p.key === exp.key)
    assert(item, `能力包目录应包含平台 ${exp.key}`)
    assert.equal(item.name, exp.name)
    assert.equal(item.url, exp.url)
    assert(item.origins.includes(exp.origin))
    assert.equal(item.accountInfo, true)
    assert(Array.isArray(item.responsePaths) && item.responsePaths.length > 0)
  }
})

test('六大新平台账号打开：根据平台Key解析官方创作者入口、恢复会话并绑定会话观察器', async () => {
  const pr = new PlatformRuntime(runtimeDir)
  const { runtime } = await pr.load()

  const platforms = ['baijiahao', 'toutiaohao', 'zhihu', 'qiehao', 'souhuhao', 'wangyihao']

  let source = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8')
  source = source.replace(
    "return { ok: false, error: error instanceof ProfileValidationError ? error.message : '环境启动失败，请检查网络与本机运行时后重试。' }",
    "return { ok: false, error: error.stack || error.message }"
  )
  const start = source.indexOf('  async function executeLaunchEncrypted (')
  const end = source.indexOf("  handle('window:action',", start)
  assert(start >= 0 && end > start)

  for (const platformKey of platforms) {
    const definition = runtime.catalog.find(item => item.key === platformKey)
    assert(definition)

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), `launch-${platformKey}-`))
    const repository = new EnvironmentRepository(directory)
    await repository.load()

    const domain = new URL(definition.url).hostname
    const profile = {
      id: `acc-${platformKey}-001`,
      name: `${definition.name}-测试创作者`,
      url: definition.url,
      platformKey,
      platformUserId: `uid-${platformKey}-888`,
      fingerprint: null,
      session: {
        format: 'desktop-session-v1',
        version: 1,
        origins: definition.origins,
        cookies: [{ name: 'test_token', value: 'secret123', domain, path: '/', secure: true, httpOnly: true }],
        storage: {}
      }
    }

    let opened = null
    let observed = null
    let handler = null

    const sandbox = {
      console: console,
      require, fs, path, URL, randomUUID: crypto.randomUUID, createProfileRecord, ProfileValidationError,
      validateSessionSnapshot,
      assertTrusted () {},
      assertFingerprintSave () {},
      fingerprintRuntime: {},
      encryptedLaunchRequests: {
        consume: () => ({
          profile: structuredClone(profile),
          reference: { origin: 'http://127.0.0.1:8088', scope: 'workspace-main', resourceId: profile.id }
        })
      },
      environmentRepository: repository,
      platformRuntime: { load: async () => ({ runtime }) },
      capabilityRegistry: { normalize: input => input },
      handle: (_channel, callback) => {
      handler = async (...args) => {
        try {
          return await callback(...args)
        } catch (e) {
          console.error('HANDLED ERROR:', e)
          throw e
        }
      }
    },
      attachAccountSessionObserver: (tabId, config) => { observed = { tabId, config } },
      tabBrowser: {
        openEnvironment: async (environment, policy, session) => {
          opened = { environment, policy, session }
          return { tabId: `tab-${platformKey}-1` }
        },
        isOpen: () => false,
        tabIdsForEnvironment: () => []
      }
    }

    vm.runInNewContext(source.slice(start, end), sandbox)
    const result = await handler({ sender: {} }, { capabilities: [], allowedOrigins: definition.origins })
    assert.equal(result.ok, true, result.error)
    assert(opened, `平台 ${platformKey} 应成功调用 openEnvironment`)
    assert.equal(opened.environment.creationUrl, definition.url, `${platformKey} 应导航至平台创作者首页`)
    assert.equal(opened.policy.authType, 'platform')
    assert.equal(opened.policy.authConfig.accountId, profile.id)
    assert.equal(opened.policy.authConfig.platformKey, platformKey)
    assert.equal(opened.policy.authConfig.expectedUserId, `uid-${platformKey}-888`)
    assert.equal(opened.session.cookies[0].name, 'test_token')
    assert.equal(opened.session.cookies[0].value, 'secret123')
    assert(observed, `${platformKey} 应触发 attachAccountSessionObserver`)
    assert.equal(observed.tabId, `tab-${platformKey}-1`)
    assert.equal(observed.config.accountId, profile.id)
    assert.equal(observed.config.expectedUserId, `uid-${platformKey}-888`)
  }
})

test('六大新平台账号保存时触发能力包核验，身份匹配则成功推送并在 UID 不一致时拦截', async () => {
  const pr = new PlatformRuntime(runtimeDir)
  const { runtime } = await pr.load()
  const platforms = ['baijiahao', 'toutiaohao', 'zhihu', 'qiehao', 'souhuhao', 'wangyihao']

  const source = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8')
  const saveAuthSlice = source.slice(source.indexOf('  async function saveTabAuth ('), source.indexOf("  handle('tabs:save-auth',"))

  for (const platformKey of platforms) {
    const definition = runtime.catalog.find(p => p.key === platformKey)
    assert(definition)

    const origin = definition.origins[0]
    const domain = new URL(origin).hostname
    const expectedUserId = `author-${platformKey}-999`
    let queries = 0
    const messages = []

    const tab = {
      id: `tab-${platformKey}`,
      authType: 'platform',
      authConfig: {
        accountId: `acc-${platformKey}`,
        platformKey,
        expectedUserId
      }
    }

    const contents = {
      isDestroyed: () => false,
      getURL: () => definition.url,
      session: {
        cookies: {
          flushStore: async () => {},
          get: async () => [
            { name: `${platformKey}_sess`, value: 'val-123', domain: '.' + domain, path: '/' },
            { name: 'unrelated', value: 'ignore', domain: 'other.domain.com', path: '/' }
          ]
        }
      },
      executeJavaScript: async () => ({})
    }
    tab.view = { webContents: contents }

    let mockIdentity = { platformUserId: expectedUserId, name: `${definition.name}作者`, avatar: 'https://avatar.test/pic.png' }

    const sandbox = {
      URL, ProfileValidationError, path, process, sessionObserver: null,
      tabBrowser: { getTab: () => tab, notify () {} },
      platformRuntime: {
        load: async () => ({ runtime }),
        getAccountInfo: async input => {
          queries++
          assert.equal(input.platformKey, platformKey)
          return mockIdentity ? { ok: true, identity: mockIdentity } : { ok: false, error: '登录失效' }
        }
      },
      dashboardView: {
        webContents: {
          isDestroyed: () => false,
          send: (channel, payload) => messages.push({ channel, payload })
        }
      },
      dashboardWindow: null
    }

    vm.runInNewContext(saveAuthSlice, sandbox)
    const result = await sandbox.saveTabAuth(tab.id, true)
    assert.equal(result.ok, true)
    assert.equal(queries, 1)
    assert.equal(result.data.platformKey, platformKey)
    assert.equal(result.data.identity.platformUserId, expectedUserId)
    assert.equal(result.data.identity.name, `${definition.name}作者`)
    assert.equal(result.data.cookies.length, 1)
    assert.equal(result.data.cookies[0].name, `${platformKey}_sess`)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].channel, 'authorization:saved')

    // UID 不一致时必须拒绝更新
    mockIdentity = { platformUserId: 'wrong-uid', name: '不同作者', avatar: '' }
    await assert.rejects(sandbox.saveTabAuth(tab.id, true), /当前登录账号与原账号不一致/)
    assert.equal(messages.length, 1, 'UID 不一致时不应向业务界面推送更新')
  }
})
