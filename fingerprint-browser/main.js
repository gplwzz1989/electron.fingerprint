const path = require('node:path')
const fs = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { app, BrowserWindow, WebContentsView, Menu, dialog, ipcMain, shell, safeStorage, screen, webContents, session, protocol, net } = require('electron/main')
const { pathToFileURL } = require('node:url')
const { TabCapabilities } = require('./tab-capabilities')
const { bridgeArguments } = require('./client-api-contract')
const {
  ensureObjectRequest,
  createResponseEnvelope,
  createErrorEnvelope,
  createEventEnvelope
} = require('./protocol-envelope')
const capabilityRegistry = new TabCapabilities()
const { SessionObserver } = require('./session-observer')
const { validateSessionSnapshot } = require('./session-restore')
let sessionObserver
const { PlatformRuntime } = require('./platform-runtime')
const { PlatformPackageManager } = require('./platform-package-manager')
let platformPackages
let platformRuntime
const { MediaPublishHost, MediaClientError } = require('./media-publish-host')
const { ChatGPTImageBrowser } = require('./media-publish-chatgpt-browser')
let mediaPublishHost
const { TabBrowser } = require('./browser-tabs')
const { ExtensionManager } = require('./extension-manager')
let extensionManager
const extensionWindows = new Set()
const { ExtensionPopup } = require('./extension-popup')
const extensionPopup = new ExtensionPopup(() => dashboardWindow)
const { TaskRepository } = require('./task-repository')
const { TaskGateway } = require('./task-gateway')
let taskRepository
let taskGateway
const { EnvironmentRepository } = require('./environment-repository')
const { GroupRepository, DEFAULT_GROUP_NAME } = require('./group-repository')
const { ProfileRepository } = require('./profile-repository')
const { previewFingerprintProfile, assertFingerprintSave } = require('./fingerprint-review')
const {
  assertTLSFingerprintRuntimeVersion,
  resolveTLSConfigForBrowser,
  getTLSVersionPreset,
  CHROME_TLS_VERSION_PRESETS
} = require('./tls-fingerprint')
const { dataRoot: resolveDataRoot } = require('./data-directory')
const {
  DEFAULT_URL,
  ProfileValidationError,
  createProfileRecord,
  getDefaultProfile,
  getPresetTemplates,
  normalizeUrl
} = require('./profile-store')
const { AutomationServer } = require('./automation-server')
const { detectExitIp, alignFingerprintWithGeo } = require('./geo-ip')
const { getRecommendedGPUList } = require('./webgl-topology')
const {
  humanoidClick,
  humanoidType,
  humanoidImeType,
  humanoidDrag,
  humanoidScroll
} = require('./humanoid-actions')
const { PlatformAutomationManager } = require('./platform-automation')
const { isXPlatformUrl } = require('./platform-automation/platforms/x/selectors')
const { generateStealthScript } = require('./stealth-engine')
const { getClientConfig } = require('./client-config')
const { EncryptedLaunchRequests } = require('./encrypted-launch-requests')
const encryptedLaunchRequests = new EncryptedLaunchRequests()
const { ClientUpdater } = require('./client-updater')
const { spawn } = require('node:child_process')
const { createLocalProfileProtection } = require('./local-profile-protection')
let clientConfig = null

let initialDataRoot = resolveDataRoot()
const fingerprintRuntime = { platform: process.platform, chromiumVersion: process.versions.chrome }
// WebGPU 防护由所属 Session 的图形模块控制，避免影响未启用保护的环境。
// 禁用 Blink 自动化受控特性，规避各类风控与 BotGuard 对自动化标志的底层探测
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled')

// 注册 local-media 特权协议，允许 SaaS 管理页面安全访问与直接展示本地媒体资源
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'local-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
])

function resolveLocalMediaPath (rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    const queryPath = parsed.searchParams.get('path')
    if (queryPath) return path.normalize(queryPath)
    let full = (parsed.host && !['local', 'localhost'].includes(parsed.host))
      ? (parsed.host + parsed.pathname)
      : parsed.pathname
    if (full.startsWith('/') && /^\/[a-zA-Z]:/.test(full)) {
      full = full.slice(1)
    }
    return path.normalize(decodeURIComponent(full))
  } catch {
    return null
  }
}

// 全局 WebContents 增强：禁用后台限速，并对 webview 页面自动装载可见性与焦点保持脚本
app.on('web-contents-created', (_event, contents) => {
  if (typeof contents.setBackgroundThrottling === 'function') {
    contents.setBackgroundThrottling(false)
  }
  if (typeof contents.getType === 'function' && contents.getType() === 'webview') {
    contents.on('dom-ready', () => {
      void contents.executeJavaScript(generateStealthScript()).catch(() => {})
    })
  }
})

try {
  clientConfig = getClientConfig({ packaged: app.isPackaged })
  if (!process.env.FP_BROWSER_DATA_DIR) {
    if (clientConfig.applicationId !== 'com.qijie.fingerprintbrowser') {
      initialDataRoot = path.join(app.getPath('appData'), clientConfig.applicationId)
    } else if (clientConfig.environment !== 'prod') {
      initialDataRoot = path.join(initialDataRoot, clientConfig.environment)
    }
  }
  app.setName(clientConfig.appName)
  app.setPath('userData', initialDataRoot)
  app.setPath('sessionData', initialDataRoot)
} catch {
  dialog.showErrorBox('应用数据目录不可用', '无法创建应用数据目录，请检查用户目录权限或设置可写的数据目录。')
  app.exit(1)
}

let dashboardWindow = null
let dashboardView = null
let profileRepository = null
let environmentRepository = null
let groupRepository = null
let tabBrowser = null
let automationServer = null
let clientUpdater = null
let xGrokAutomation = null
let xGrokPanelWindow = null
let xGrokPanelReady = null
let xGrokPanelEnvironmentId = null
let mediaHub = null
let creatorHub = null
let quitting = false
let startup = Promise.resolve()

function notifyBusiness (channel, data = {}) {
  const payload = createEventEnvelope(channel, data, 'main')
  const targets = [dashboardView?.webContents, ...[...(tabBrowser?.tabs.values() || [])].filter(tab => tab.kind === 'managed').map(tab => tab.view.webContents)].filter(Boolean)
  for (const sender of targets) {
    try { capabilityRegistry.assert({ sender, senderFrame: sender.mainFrame }, channel.replace(':changed', ':list')); sender.send(channel, payload) } catch {}
  }
}

const APPLICATION_ID = clientConfig.applicationId.endsWith(`.${clientConfig.environment}`)
  ? clientConfig.applicationId
  : clientConfig.applicationId + (clientConfig?.environment && clientConfig.environment !== 'prod' ? `.${clientConfig.environment}` : '')
const APPLICATION_ICON = process.platform === 'win32'
  ? path.join(__dirname, 'assets', 'saas.ico')
  : path.join(__dirname, 'assets', 'saas.png')

function hideXGrokPanel () {
  if (xGrokPanelWindow && !xGrokPanelWindow.isDestroyed() && xGrokPanelWindow.isVisible()) {
    xGrokPanelWindow.hide()
  }
  xGrokPanelEnvironmentId = null
}

function ensureXGrokPanelWindow () {
  if (xGrokPanelWindow && !xGrokPanelWindow.isDestroyed()) return xGrokPanelWindow
  if (!dashboardWindow || dashboardWindow.isDestroyed()) {
    throw new ProfileValidationError('管理窗口尚未准备好，请稍后重试。')
  }

  const panel = new BrowserWindow({
    parent: dashboardWindow,
    width: 380,
    height: 560,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'renderer', 'x-grok-panel-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  xGrokPanelWindow = panel
  capabilityRegistry.register(panel.webContents, 'panel', { pinnedUrl: pathToFileURL(path.join(__dirname, 'renderer', 'x-grok-panel.html')).href })
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panel.webContents.on('will-navigate', event => event.preventDefault())
  panel.on('closed', () => {
    if (xGrokPanelWindow === panel) {
      xGrokPanelWindow = null
      xGrokPanelReady = null
      xGrokPanelEnvironmentId = null
    }
  })
  xGrokPanelReady = panel.loadFile(path.join(__dirname, 'renderer', 'x-grok-panel.html'))
    .catch(error => {
      if (xGrokPanelWindow === panel) {
        panel.destroy()
        xGrokPanelWindow = null
        xGrokPanelReady = null
      }
      throw error
    })
  return panel
}

function positionXGrokPanelWindow () {
  if (!dashboardWindow || dashboardWindow.isDestroyed() ||
      !xGrokPanelWindow || xGrokPanelWindow.isDestroyed()) return
  const [parentX, parentY] = dashboardWindow.getPosition()
  const [parentWidth] = dashboardWindow.getSize()
  const [panelWidth] = xGrokPanelWindow.getSize()
  xGrokPanelWindow.setPosition(
    Math.max(0, parentX + parentWidth - panelWidth - 18),
    Math.max(0, parentY + 88)
  )
}

async function showXGrokPanel (environmentId) {
  const panel = ensureXGrokPanelWindow()
  if (xGrokPanelReady) await xGrokPanelReady

  if (panel.isVisible() && xGrokPanelEnvironmentId === environmentId) {
    hideXGrokPanel()
    return false
  }

  xGrokPanelEnvironmentId = environmentId
  panel.webContents.send('x-grok:panel-environment', environmentId)
  positionXGrokPanelWindow()
  panel.show()
  panel.focus()
  return true
}

async function acquireClientLock () {
  // 客户端锁与配置、备用数据目录及发行包位置无关，同一系统用户只启动一个客户端。
  const lockRoot = path.join(app.getPath('temp'), `${APPLICATION_ID}-${process.getuid ? process.getuid() : 'user'}`)
  await fs.mkdir(lockRoot, { recursive: true })
  const dataRoot = app.getPath('userData')
  const applicationName = app.getName()
  try {
    app.setName(APPLICATION_ID)
    app.setPath('userData', lockRoot)
    return app.requestSingleInstanceLock()
  } finally {
    app.setPath('userData', dataRoot)
    app.setName(applicationName)
  }
}

async function activateClient () {
  try {
    await startup
    if (quitting) return
    if (!dashboardWindow || dashboardWindow.isDestroyed()) await createDashboard()
    if (dashboardWindow.isMinimized()) dashboardWindow.restore()
    dashboardWindow.show()
    dashboardWindow.focus()
  } catch {
    console.error('激活客户端失败，请从任务栏重新打开窗口。')
  }
}

async function ensureUserDataPath () {
  const configuredPath = process.env.FP_BROWSER_DATA_DIR?.trim()
  const candidates = [configuredPath ? path.resolve(configuredPath) : initialDataRoot]

  for (const candidate of candidates) {
    try {
      await fs.mkdir(candidate, { recursive: true })
      const probePath = path.join(candidate, `.write-check-${process.pid}`)
      const handle = await fs.open(probePath, 'w')
      await handle.close()
      await fs.unlink(probePath)
      if (candidate !== app.getPath('userData')) {
        app.setPath('userData', candidate)
        app.setPath('sessionData', candidate)
        console.warn(`[启动应用] 默认数据目录不可写，已切换到：${candidate}`)
      }
      return candidate
    } catch {
      console.warn(`[启动应用] 应用数据目录不可写：${candidate}`)
    }
  }
  throw new ProfileValidationError('应用数据目录不可写，请检查用户目录权限或设置 FP_BROWSER_DATA_DIR。')
}

function startupErrorMessage (error) {
  if (error instanceof ProfileValidationError) return error.message
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return '应用数据目录不可写，请检查用户目录权限后重试。'
  return '无法读取或初始化浏览器配置，请检查应用数据目录后重试。'
}

function clone (value) {
  return JSON.parse(JSON.stringify(value))
}

function errorResult (context, error, fallback) {
  console.error(`[${context}]`, error)
  const message = error instanceof ProfileValidationError || error?.result ? error.message : fallback
  return { ok: false, error: message, ...(error?.result || {}) }
}

function profileSeedPath () {
  return path.join(__dirname, 'profiles', 'win11-cn-desktop.json')
}

function defaultUserAgent () {
  const chromeVersion = process.versions.chrome || '138.0.0.0'
  const platform = process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64'
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`
}

async function loadProfiles () {
  const userDataPath = app.getPath('userData')
  profileRepository = new ProfileRepository(path.join(userDataPath, 'profiles.json'), undefined, createLocalProfileProtection(safeStorage))
  const result = await profileRepository.load([])
  if (!result.recovered) await profileRepository.persist(profileRepository.list())
  return result
}

async function launchProfile (payload) {
  if (!payload || typeof payload !== 'object') throw new ProfileValidationError('启动参数无效。')
  const profile = profileRepository.list().find(item => item.id === payload.id)
  if (!profile) throw new ProfileValidationError('找不到要启动的浏览器配置。')
  const targetUrl = normalizeUrl(payload.url === undefined ? profile.url : String(payload.url).trim())
  await groupRepository.ensure(profile.group)
  return await tabBrowser.open(profile, targetUrl, payload.operationId)
}

async function preparePlatformAuthorization (owner, input) {
  const task = input?.task
  if (!task || typeof task.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(task.id) || !['authorize', 'reauthorize', 'check'].includes(task.mode)) throw new ProfileValidationError('平台授权任务无效。')
  if (typeof input.scope !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(input.scope)) throw new ProfileValidationError('授权团队标识无效。')
  const resourceId = typeof input.resourceId === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(input.resourceId) ? input.resourceId : null
  const origin = new URL(owner.getURL()).origin
  const policy = capabilityRegistry.normalize({ capabilities: [], allowedOrigins: [] })

  // 未选择环境时：直接创建受控标签页，不挂载任何环境与指纹配置，使用浏览器原生环境。
  if (!resourceId) {
    const result = await tabBrowser.openOrdinary('about:blank', { kind: 'managed', ...policy })
    return { tabId: result.tabId, environmentId: null }
  }

  let environment
  let result
  let candidates = environmentRepository.list().filter(item => item.externalReference?.origin === origin && item.externalReference?.scope === input.scope && item.externalReference?.resourceId === resourceId)

  // 跨设备或未曾打开过的远端环境：通过服务端提供的启动信封安全初始化本地配置，无需先手动打开环境。
  if (!candidates.length && input.envelope && input.requestId) {
    try {
      const { profile: decrypted, reference } = encryptedLaunchRequests.consume(owner, { requestId: input.requestId, envelope: input.envelope })
      const nativeId = 'remote-' + require('node:crypto').createHash('sha256').update(JSON.stringify(reference)).digest('hex')
      decrypted.id = nativeId
      const profile = createProfileRecord(decrypted)
      profile.fingerprint.id = profile.id
      try {
        if (profile.fingerprint && profile.fingerprint.enabled !== false) {
          try {
        if (profile.fingerprint && profile.fingerprint.enabled !== false) {
          assertFingerprintSave(profile.fingerprint, fingerprintRuntime, profile.proxy)
        }
      } catch (fpErr) {
        console.warn('[授权环境创建] 指纹非严格匹配，继续使用:', fpErr.message)
      }
        }
      } catch (fpErr) {
        console.warn('[授权环境准备] 指纹非严格匹配，继续使用:', fpErr.message)
      }
      const createdEnv = await environmentRepository.create(profile, profile.url || 'about:blank', { preserveFingerprint: true, externalReference: reference })
      candidates = [createdEnv]
    } catch (err) {
      console.warn('[授权环境准备] 从服务端信封初始化本地环境未完成:', err?.message || err)
    }
  }

  const source = candidates.find(item => !item.externalReference?.authorizationOperationId) || candidates[0]
  if (source) {
    if (task.mode === 'authorize' && !task.expectedUserId) {
      const profileId = `authorization-${task.id}`
      const profile = createProfileRecord({ id: profileId, name: `${source.profileName} 授权`, group: source.group, storage: source.storage, url: 'about:blank', revision: source.profileRevision, fingerprint: { ...source.fingerprint, id: profileId }, tlsFingerprint: source.tlsFingerprint, proxy: source.proxy })
      try {
        if (profile.fingerprint && profile.fingerprint.enabled !== false) {
          assertFingerprintSave(profile.fingerprint, fingerprintRuntime, profile.proxy)
        }
      } catch (fpErr) {
        console.warn('[授权环境创建] 指纹非严格匹配，继续使用:', fpErr.message)
      }
      environment = await environmentRepository.create(profile, 'about:blank', { preserveFingerprint: true, externalReference: { origin, scope: input.scope, resourceId, authorizationOperationId: task.id } })
      result = await tabBrowser.openEnvironment(environment, policy)
    } else if (tabBrowser.isOpen(source.id)) {
      environment = source
      result = await tabBrowser.openPage(environment, randomUUID(), 'about:blank', policy)
    } else {
      environment = source
      result = await tabBrowser.openEnvironment(environment, policy)
    }
  }

  if (!environment || !result) {
    result = await tabBrowser.openOrdinary('about:blank', { kind: 'managed', name: input.name, authType: 'platform', showSaveButton: input.showSaveButton !== false, authConfig: input, ...policy })
  }
  const tab = tabBrowser.tabs?.get?.(result.tabId) || null
  if (tab) {
    tab.authType = 'platform'
    tab.showSaveButton = input.showSaveButton !== false
    if (input.name && typeof input.name === 'string' && input.name.trim()) {
      tab.pinnedTitle = input.name.trim()
      tab.title = tab.pinnedTitle
    }
    tab.authConfig = { ...input, type: 'platform', ownerSenderId: owner.id }
  }
  return { tabId: result.tabId, environmentId: environment?.id || null }
}

async function installClientUpdate () {
  try {
    const prepared = await clientUpdater.prepareInstall()
    const result = await dialog.showMessageBox(dashboardWindow, { type: 'question', title: '安装客户端更新', message: '安装将关闭当前全部标签页。请先保存网页中的操作，客户端会保存环境会话后退出。', detail: 'Windows 将请求安装权限。便携版执行此操作后会安装到系统中的客户端目录。', buttons: ['取消', '保存会话并安装'], defaultId: 0, cancelId: 0 })
    if (result.response !== 1) return { ok: true, cancelled: true }
    await clientUpdater.prepareInstall()
    const helper = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'update-installer.ps1'), '-ClientProcessId', String(process.pid), '-InstallerPath', prepared.installer, '-ExpectedHash', prepared.sha256], { detached: true, stdio: 'ignore', windowsHide: true })
    await new Promise((resolve, reject) => { helper.once('spawn', resolve); helper.once('error', reject) }); helper.unref()
    clientUpdater.setState({ status: 'installing', message: '正在保存会话并准备安装。' }); app.quit()
    return { ok: true }
  } catch (error) { return { ok: false, error: /^(更新|启动配置)/.test(error.message) ? error.message : '无法开始安装更新，请稍后重试。' } }
}

function registerIpc () {
  const channels = new WeakMap()
  const handle = (channel, listener) => ipcMain.handle(channel, async (event, ...args) => {
    channels.set(event, channel)
    try { assertTrusted(event); return await listener(event, ...args) } catch (error) { return { ok: false, error: error instanceof ProfileValidationError || error instanceof MediaClientError ? error.message : '客户端操作未完成，请重试。', ...(error instanceof MediaClientError ? { code: error.code, retryable: false } : {}) } }
  })
  // 固定工作空间、客户端标签栏和系统创建标签按实际来源及授权调用接口，普通网页不能提权。
  function assertTrusted (event) {
    if (quitting) throw new ProfileValidationError('应用正在退出，请稍后重新打开。')
    capabilityRegistry.assert(event, channels.get(event))
  }
  const notifyExtensions = () => {
    if (dashboardWindow && !dashboardWindow.isDestroyed()) dashboardWindow.webContents.send('extensions:changed')
    for (const tab of tabBrowser.tabs.values()) {
      if (tab.kind === 'extensions' && !tab.view.webContents.isDestroyed()) tab.view.webContents.send('extensions:changed')
    }
  }
  ipcMain.on('extensions:dismiss-popup', event => extensionPopup.dismiss(event))
  handle('extensions:close-popup', async () => { extensionPopup.close(); return { ok: true } })
  handle('extensions:toolbar', async () => ({ ok: true, extensions: extensionManager.list().filter(item => item.enabled && item.hasPopup && !item.pendingDelete).map(item => ({ id: item.id, name: item.name })) }))
  handle('extensions:popup', async (_event, input) => {
    const tab = tabBrowser.tabs.get(tabBrowser.activeId)
    const profileSession = tab?.kind === 'extensions' ? tab.extensionTargetSession : tab?.view.webContents.session || session.fromPartition('persist:ordinary-browser')
    return { ok: true, opened: await extensionPopup.open({ id: input?.id, profileSession, url: extensionManager.pageUrl(profileSession, input?.id, 'popup'), anchor: input?.anchor }) }
  })
  handle('extensions:list', async () => {
    await extensionManager.pending
    return { ok: true, extensions: extensionManager.list() }
  })
  handle('extensions:install', async (_event, kind) => {
    if (!['directory', 'zip'].includes(kind)) throw new ProfileValidationError('请选择插件目录或 ZIP 文件。')
    const selected = await dialog.showOpenDialog(dashboardWindow, { title: kind === 'directory' ? '选择包含 manifest.json 的插件目录' : '选择插件 ZIP 文件', properties: kind === 'directory' ? ['openDirectory'] : ['openFile'], ...(kind === 'zip' ? { filters: [{ name: '插件 ZIP 压缩包', extensions: ['zip'] }] } : {}) })
    if (selected.canceled || !selected.filePaths.length) return { ok: true, canceled: true }
    try {
      const result = await extensionManager.install(selected.filePaths[0], async record => {
        const confirmation = await dialog.showMessageBox(dashboardWindow, { type: 'question', title: '安装插件', message: `安装“${record.name}”？`, detail: `版本 ${record.version}\n\n请求权限\n${record.permissions.join('\n') || '未声明额外权限'}\n\n已启用插件会应用于普通标签和各指纹环境，请仅安装可信来源的插件。`, buttons: ['取消', '安装'], defaultId: 0, cancelId: 0, noLink: true })
        return confirmation.response === 1
      })
      return { ok: true, ...result, extensions: extensionManager.list() }
    } finally { notifyExtensions() }
  })
  handle('extensions:set-enabled', async (_event, input) => {
    try { await extensionManager.setEnabled(input?.id, input?.enabled); return { ok: true, extensions: extensionManager.list() } } finally { notifyExtensions() }
  })
  handle('extensions:remove', async (_event, id) => {
    try { await extensionManager.remove(id); return { ok: true, extensions: extensionManager.list() } } finally { notifyExtensions() }
  })
  handle('extensions:open', async (event, input) => {
    const tab = [...tabBrowser.tabs.values()].find(item => item.kind === 'extensions' && item.view.webContents === event.sender)
    if (!tab || !['popup', 'options'].includes(input?.type)) throw new ProfileValidationError('插件页面参数无效。')
    const profileSession = tab.extensionTargetSession
    const url = extensionManager.pageUrl(profileSession, input.id, input.type)
    if (input.type === 'popup') {
      const anchor = await dashboardWindow.webContents.executeJavaScript(`(() => {
        const button = [...document.querySelectorAll('.extension-button')].find(item => item.dataset.id === ${JSON.stringify(input.id)})
        if (!button) return null
        const bounds = button.getBoundingClientRect()
        return { right: bounds.right, bottom: bounds.bottom + 6 }
      })()`)
      await extensionPopup.open({ id: input.id, profileSession, url, anchor })
      return { ok: true }
    }
    const hostname = new URL(url).hostname
    const window = new BrowserWindow({ width: 920, height: 700, parent: dashboardWindow, autoHideMenuBar: true, title: '插件设置', webPreferences: { session: profileSession, contextIsolation: true, nodeIntegration: false, sandbox: true } })
    const entry = { window, profileSession, id: input.id }
    extensionWindows.add(entry)
    window.on('closed', () => extensionWindows.delete(entry))
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const guard = (event, destination) => { const next = new URL(destination); if (next.protocol !== 'chrome-extension:' || next.hostname !== hostname) event.preventDefault() }
    window.webContents.on('will-navigate', guard)
    window.webContents.on('will-redirect', guard)
    try { await window.loadURL(url) } catch { window.destroy(); throw new ProfileValidationError('插件页面打开失败，请检查插件文件和兼容性。') }
    return { ok: true }
  })
  for (const [action, method] of Object.entries({ capabilities: 'capabilities', submit: 'submit', options: 'query', read: 'read', cancel: 'cancel', resume: 'resume' })) {
    handle('media-publish:' + action, async (event, input) => {
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以调用发布功能。')
      if (!mediaPublishHost) throw new MediaClientError('CAPABILITY_UNAVAILABLE', '发布执行层尚未初始化完成。')
      return await mediaPublishHost[method](input)
    })
  }
  handle('media-publish:allow-local-media', async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以授权本地文件。')
    const list = Array.isArray(input?.paths) ? input.paths : (Array.isArray(input?.files) ? input.files : (typeof input?.path === 'string' ? [input.path] : (typeof input === 'string' ? [input] : [])))
    let added = 0
    for (const p of list) {
      if (typeof p === 'string' && p.trim()) {
        mediaPublishHost?.allowLocalFile(p)
        added++
      }
    }
    if (added > 0) return { ok: true }
    return { ok: false, error: '本地文件路径无效。' }
  })
  handle('media-publish:import-word', async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以导入 Word。')
    if (!mediaPublishHost?.available) throw new MediaClientError('CAPABILITY_UNAVAILABLE', '文档解析能力尚未就绪，请稍后重试。')
    if (!(input?.bytes instanceof Uint8Array) || !input.bytes.length || input.bytes.length > 30 * 1024 * 1024) throw new MediaClientError('INVALID_INPUT', '请选择有效且不超过 30 MB 的 .docx 文件。')
    return await mediaPublishHost.parseWord({ bytes: input.bytes })
  })
  handle('application:runtime', async event => {
    try { assertTrusted(event); return { ok: true, platform: process.platform, chromiumVersion: process.versions.chrome, environment: clientConfig.environment, protocolVersion: 1, appName: clientConfig.appName, capabilities: mediaPublishHost?.available ? ['media-publish-v1', 'media-publish-options-v1', 'media-publish-video-input-v1', 'media-publish-local-file-v1', 'media-publish-article-v1'] : [] } } catch { return { ok: false, error: '当前页面无权访问本机能力。' } }
  })
  handle('system:get-runtime', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'system.getRuntime')
      return createResponseEnvelope(true, {
        platform: process.platform,
        chromiumVersion: process.versions.chrome,
        environment: clientConfig.environment,
        appName: clientConfig.appName,
        protocolVersion: 2,
        shellVersion: 2
      }, 'SUCCESS', '获取系统运行时信息成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'SYS_RUNTIME_ERROR', err.message || '当前页面无权访问本机能力。', null, req?.traceId)
    }
  })
  handle('system:control-window', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'system.controlWindow')
      const action = req?.action
      if (action === 'minimize') dashboardWindow?.minimize()
      else if (action === 'maximize') {
        if (dashboardWindow?.isMaximized()) dashboardWindow.unmaximize()
        else dashboardWindow?.maximize()
      }
      else if (action === 'restore') dashboardWindow?.restore()
      else if (action === 'exit') dashboardWindow?.close()
      else {
        const err = new Error('无效的窗口控制动作。')
        err.code = 'INVALID_WINDOW_ACTION'
        throw err
      }
      return createResponseEnvelope(true, undefined, 'SUCCESS', '窗口操作成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'SYS_WINDOW_ERROR', err.message || '窗口操作失败。', null, req?.traceId)
    }
  })
  handle('system:get-update-status', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'system.getUpdateStatus')
      return createResponseEnvelope(true, clientUpdater.snapshot(), 'SUCCESS', '获取更新状态成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'SYS_UPDATE_STATUS_ERROR', err.message || '获取更新状态失败。', null, req?.traceId)
    }
  })
  handle('system:check-updates', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'system.checkUpdates')
      const result = await clientUpdater.check()
      return createResponseEnvelope(true, result, 'SUCCESS', '检查更新完成', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'SYS_UPDATE_CHECK_ERROR', err.message || '检查客户端更新失败。', null, req?.traceId)
    }
  })
  handle('system:install-update', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'system.installUpdate')
      const installRes = await installClientUpdate()
      if (!installRes?.ok) {
        return createErrorEnvelope('SYS_UPDATE_INSTALL_FAILED', installRes?.error || '安装更新失败。', null, req?.traceId)
      }
      return createResponseEnvelope(true, undefined, 'SUCCESS', installRes?.cancelled ? '更新安装已取消' : '准备开始安装更新', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'SYS_UPDATE_INSTALL_ERROR', err.message || '触发安装更新失败。', null, req?.traceId)
    }
  })
  handle('task:execute', async (event, payload) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以调用异步任务。')
    if (!taskGateway) throw new ProfileValidationError('任务网关尚未初始化完成。')
    return await taskGateway.execute(payload, event.sender)
  })
  handle('tasks:execute-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tasks.execute')
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以调用异步任务。')
      if (!taskGateway) throw new ProfileValidationError('任务网关尚未初始化完成。')
      return await taskGateway.execute(req, event.sender)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TASK_EXECUTE_ERROR', err.message || '调用异步任务失败。', null, req?.traceId)
    }
  })
  handle('task:query', async (event, payload) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以查询异步任务。')
    if (!taskGateway) throw new ProfileValidationError('任务网关尚未初始化完成。')
    return await taskGateway.query(payload)
  })
  handle('tasks:query-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tasks.query')
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以查询异步任务。')
      if (!taskGateway) throw new ProfileValidationError('任务网关尚未初始化完成。')
      return await taskGateway.query(req)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TASK_QUERY_ERROR', err.message || '查询异步任务失败。', null, req?.traceId)
    }
  })
  handle('task:cancel', async (event, payload) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以取消异步任务。')
    if (!taskGateway) throw new ProfileValidationError('任务网关尚未初始化完成。')
    return await taskGateway.cancel(payload)
  })
  handle('tasks:cancel-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tasks.cancel')
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以取消异步任务。')
      if (!taskGateway) throw new ProfileValidationError('任务网关尚未初始化完成。')
      const result = await taskGateway.cancel(req)
      return createResponseEnvelope(true, result, 'SUCCESS', '取消异步任务成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TASK_CANCEL_ERROR', err.message || '取消异步任务失败。', null, req?.traceId)
    }
  })
  handle('platform:get-status-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'platform.getStatus')
      platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
      const { manifest } = await platformRuntime.load()
      return createResponseEnvelope(true, {
        version: manifest.version,
        protocol: 'platform-runtime-v3',
        capabilities: ['session-document-v1', 'session-account-info-v1'],
        update: platformPackages?.state
      }, 'SUCCESS', '获取平台能力状态成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'PLATFORM_STATUS_ERROR', err.message || '获取平台能力状态失败。', null, req?.traceId)
    }
  })
  handle('platform:start-auth-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'platform.startAuth')
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以调用平台能力。')
      const input = {
        platformKey: req.platformKey,
        environmentId: req.environmentId,
        accountId: req.accountId,
        mode: req.mode || 'login',
        task: req
      }
      platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
      sessionObserver ||= new SessionObserver(tabBrowser)
      const desktop = { capabilities: ['session-document-v1', 'session-account-info-v1'] }
      for (const [method, operation] of Object.entries({ observeSession: 'open', readSession: 'read', readAccountSession: 'accountSession', captureSession: 'capture', closeSession: 'close' })) {
        desktop[method] = async payload => ({ ok: true, ...await sessionObserver[operation](event.sender, operation === 'close' ? payload.id : payload, operation === 'capture' ? desktop.authorizeCapture : null) })
      }
      desktop.refreshIdentity = async () => {
        const policy = desktop.authorizeCapture
        const contents = tabBrowser.getTab(policy.tabId)?.view?.webContents
        if (!contents || !policy.platform.identityRequest || new URL(contents.getURL()).origin !== new URL(policy.platform.url).origin) return
        await contents.executeJavaScript('fetch(' + JSON.stringify(policy.platform.identityRequest) + ', { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)')
      }
      desktop.navigate = async payload => { await tabBrowser.navigate({ ...payload, action: 'load' }); return { ok: true } }
      const prepared = await preparePlatformAuthorization(event.sender, input)
      const started = await platformRuntime.start(event.sender, { ...input, ...prepared }, desktop)
      const tab = tabBrowser.tabs?.get?.(prepared.tabId) || null
      if (tab) {
        tab.authConfig = { ...tab.authConfig, platformJobId: started.id }
        tabBrowser.notify()
      }
      return {
        ok: true,
        taskId: started.id,
        type: 'platform:authorize',
        status: 'running',
        createdAt: Date.now(),
        data: started
      }
    } catch (err) {
      return createErrorEnvelope(err.code || 'PLATFORM_AUTH_START_ERROR', err.message || '启动平台授权失败。', null, req?.traceId)
    }
  })
  handle('platform:cancel-auth-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'platform.cancelAuth')
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以调用平台能力。')
      platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
      const res = await platformRuntime.poll(event.sender, req?.taskId, true)
      return createResponseEnvelope(true, res, 'SUCCESS', '取消平台授权成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'PLATFORM_AUTH_CANCEL_ERROR', err.message || '取消平台授权失败。', null, req?.traceId)
    }
  })
  handle('platform:check-alive-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'platform.checkAlive')
      if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以调用平台能力。')
      platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
      const { runtime } = await platformRuntime.load()
      if (typeof runtime.checkAccountAlive !== 'function') {
        return { code: -2, msg: '平台能力包未提供检测接口，请升级平台能力包。', data: -2 }
      }
      return await runtime.checkAccountAlive(req)
    } catch (err) {
      return { code: -4, msg: err.message || '账号授权检测异常', data: -4 }
    }
  })
  for (const action of ['status', 'start', 'poll', 'cancel', 'check-alive']) handle(`platform:${action}`, async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以调用平台能力。')
    platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
    try {
      if (action === 'check-alive') {
        const { runtime } = await platformRuntime.load()
        if (typeof runtime.checkAccountAlive !== 'function') return { code: -2, msg: '平台能力包未提供检测接口', data: -2 }
        return await runtime.checkAccountAlive(input)
      }
      if (action === 'status') { const { manifest } = await platformRuntime.load(); return { ok: true, version: manifest.version, protocol: 'platform-runtime-v3', capabilities: ['session-document-v1', 'session-account-info-v1'], update: platformPackages?.state } }
      if (action === 'poll' || action === 'cancel') return { ok: true, ...await platformRuntime.poll(event.sender, input?.id, action === 'cancel') }
      sessionObserver ||= new SessionObserver(tabBrowser)
      const desktop = { capabilities: ['session-document-v1', 'session-account-info-v1'] }
      for (const [method, operation] of Object.entries({ observeSession: 'open', readSession: 'read', readAccountSession: 'accountSession', captureSession: 'capture', closeSession: 'close' })) desktop[method] = async payload => {
        try { return { ok: true, ...await sessionObserver[operation](event.sender, operation === 'close' ? payload.id : payload, operation === 'capture' ? desktop.authorizeCapture : null) } } catch (error) {
          console.error('[平台能力调用失败]', { method, code: error.code || error.name, site: error.stack?.split('\n').slice(1, 4).join(' ') }); throw error
        }
      }
      desktop.refreshIdentity = async () => {
        const policy = desktop.authorizeCapture
        const contents = tabBrowser.getTab(policy.tabId)?.view?.webContents
        if (!contents || !policy.platform.identityRequest || new URL(contents.getURL()).origin !== new URL(policy.platform.url).origin) return
        await contents.executeJavaScript('fetch(' + JSON.stringify(policy.platform.identityRequest) + ', { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)')
      }
      desktop.navigate = async payload => { await tabBrowser.navigate({ ...payload, action: 'load' }); return { ok: true } }
      const prepared = await preparePlatformAuthorization(event.sender, input)
      const started = await platformRuntime.start(event.sender, { ...input, ...prepared }, desktop)
      const tab = tabBrowser.tabs?.get?.(prepared.tabId) || null
      if (tab) {
        tab.authConfig = { ...tab.authConfig, platformJobId: started.id }
        tabBrowser.notify()
      }
      return { ok: true, ...started }
    } catch (error) { if (error instanceof ProfileValidationError) throw error; throw new ProfileValidationError('平台能力不可用，请检查客户端能力包配置。') }
  })
  for (const action of ['open', 'read', 'capture', 'close']) handle(`session:${action}`, async (event, input) => {
    const entry = capabilityRegistry.entries.get(event.sender.id)
    if (entry?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以管理会话观察。')
    sessionObserver ||= new SessionObserver(tabBrowser)
    try { return { ok: true, ...(await sessionObserver[action](event.sender, action === 'close' ? input.id : input)) } } catch (error) {
      if (error instanceof ProfileValidationError) throw error
      throw new ProfileValidationError('会话观察未完成，请检查登录窗口后重试。')
    }
  })
  handle('updates:status', async () => ({ ok: true, ...clientUpdater.snapshot() }))
  handle('updates:check', async () => ({ ok: true, ...await clientUpdater.check() }))
  handle('updates:install', async () => await installClientUpdate())
  handle('automation:request', async (_event, payload) => {
    if (!automationServer?.listening || !payload || typeof payload.path !== 'string' || payload.path.length > 2048) throw new ProfileValidationError('本地接口请求参数无效或服务尚未启动。')
    const base = `http://127.0.0.1:${automationServer.port}`
    const target = new URL(payload.path, base)
    const method = payload.method || 'GET'
    if (target.origin !== base || !target.pathname.startsWith('/api/v1/') || target.username || target.password || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new ProfileValidationError('只允许调用当前客户端的本地业务接口。')
    const response = await fetch(target, { method, redirect: 'error', headers: { Authorization: `Bearer ${automationServer.token}`, 'Content-Type': 'application/json' }, ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(payload.body || {}) }), signal: AbortSignal.timeout(60000) })
    return { ok: true, status: response.status, data: await response.json() }
  })
  function attachAccountSessionObserver (tabId, authConfig) {
    if (!tabId || (!authConfig?.accountId && !authConfig?.websiteAccountId)) return
    const tab = tabBrowser.getTab(tabId)
    if (!tab?.view?.webContents) return
    const contents = tab.view.webContents
    let debounceTimer = null
    let maxWaitTimer = null
    let cleanedUp = false
    let onDebuggerMessage = null
    const MAX_WAIT_MS = 5000
    const DEBOUNCE_MS = 2000

    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      clearTimeout(debounceTimer)
      clearTimeout(maxWaitTimer)
      debounceTimer = null
      maxWaitTimer = null
      try {
        contents.session?.cookies?.removeListener?.('changed', scheduleSave)
      } catch {}
      try {
        contents.removeListener?.('did-finish-load', onFinishLoad)
      } catch {}
      try {
        if (onDebuggerMessage) contents.debugger?.removeListener?.('message', onDebuggerMessage)
        if (contents.debugger?.isAttached?.()) contents.debugger.detach()
      } catch {}
    }

    const triggerSave = async () => {
      clearTimeout(debounceTimer)
      clearTimeout(maxWaitTimer)
      debounceTimer = null
      maxWaitTimer = null
      if (tab.hasPushedAuthUpdate || contents.isDestroyed()) return
      try {
        const result = await saveTabAuth(tab.id)
        const hasCredentials = result?.ok && !result.saving && (
          (Array.isArray(result.data?.cookies) && result.data.cookies.length > 0) ||
          (result.data?.storage && Object.keys(result.data.storage).length > 0)
        )
        // 平台账号在当前 Tab 生命周期内只自动 Push 一次；网站账号（custom）允许在后续 Cookie 变化或关闭时持续同步最新凭证。
        if (hasCredentials && authConfig.type !== 'custom') {
          tab.hasPushedAuthUpdate = true
          cleanup()
        }
      } catch (err) {
        console.warn('[自动更新Push失败]', err?.message || err)
      }
    }

    const scheduleSave = () => {
      if (tab.hasPushedAuthUpdate || contents.isDestroyed()) return
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(triggerSave, DEBOUNCE_MS)
      if (!maxWaitTimer) {
        maxWaitTimer = setTimeout(triggerSave, MAX_WAIT_MS)
      }
    }

    const onFinishLoad = () => {
      if (tab.hasPushedAuthUpdate || contents.isDestroyed()) return
      // 网站账号（custom）刚打开时刚恢复过会话，不在加载完成 1.5s 后盲目回写旧 Cookie，避免无意义递增服务端版本并锁死后续同步。
      if (authConfig.type === 'custom') return
      setTimeout(() => {
        if (!tab.hasPushedAuthUpdate && !contents.isDestroyed()) void triggerSave()
      }, 1500)
    }

    contents.on('did-finish-load', onFinishLoad)

    try {
      contents.session?.cookies?.on('changed', scheduleSave)
    } catch {}

    contents.once('destroyed', cleanup)

    const platformKey = authConfig.platformKey || authConfig.task?.platformKey
    if (authConfig.type === 'platform' && platformKey) {
      void (async () => {
        try {
          if (tab.hasPushedAuthUpdate || contents.isDestroyed()) return
          platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
          const { runtime, rpa } = await platformRuntime.load()
          const platformDef = runtime?.catalog?.find?.(item => item.key === platformKey)
          const responsePaths = platformDef?.responsePaths || (platformDef?.responsePath ? [platformDef.responsePath] : [])
          if ((responsePaths.length || platformDef?.documentPaths?.length) && !contents.debugger.isAttached() && !tab.hasPushedAuthUpdate && !contents.isDestroyed()) {
            contents.debugger.attach('1.3')
            await contents.debugger.sendCommand('Network.enable', { maxResourceBufferSize: platformDef.documentPaths?.length ? 2 * 1024 * 1024 : 262144 })
            const pendingRequests = new Map()
            let queryingAccount = false
            onDebuggerMessage = async (_ev, method, data) => {
              if (tab.hasPushedAuthUpdate || contents.isDestroyed()) return
              try {
                if (method === 'Network.responseReceived' && platformDef.origins.includes(new URL(data.response.url).origin) && (responsePaths.some(p => new URL(data.response.url).pathname.includes(p)) || platformDef.documentPaths?.includes(new URL(data.response.url).pathname))) {
                  const reqUrl = data.response.url
                  if (platformDef.accountInfo) {
                    if (queryingAccount || data.response.status < 200 || data.response.status >= 300) return
                    queryingAccount = true
                    try {
                      const account = await platformRuntime.getAccountInfo({ platformKey, contents })
                      if (account.ok) { tab.authConfig = { ...(tab.authConfig || {}), detectedIdentity: account.identity }; await triggerSave(); return }
                    } finally { queryingAccount = false }
                  }
                  pendingRequests.set(data.requestId, { url: reqUrl, status: data.response.status })
                } else if (method === 'Network.loadingFailed') {
                  pendingRequests.delete(data.requestId)
                } else if (method === 'Network.loadingFinished' && pendingRequests.has(data.requestId)) {
                  const reqInfo = pendingRequests.get(data.requestId)
                  pendingRequests.delete(data.requestId)
                  if (reqInfo && reqInfo.status >= 200 && reqInfo.status < 300) {
                    const result = await contents.debugger.sendCommand('Network.getResponseBody', { requestId: data.requestId })
                    const limit = platformDef.documentPaths?.includes(new URL(reqInfo.url).pathname) ? 2 * 1024 * 1024 : 262144
                    if (result.body.length > Math.ceil(limit * 4 / 3)) return
                    const raw = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body
                    if (Buffer.byteLength(raw, 'utf8') > limit) return
                    let body
                    try { body = JSON.parse(raw) } catch { if (!platformDef.documentPaths?.includes(new URL(reqInfo.url).pathname)) return; body = raw }
                    const idn = rpa?.identity?.(platformKey, body, reqInfo.url)
                    if (idn?.platformUserId) {
                      tab.authConfig = { ...(tab.authConfig || {}), detectedIdentity: idn }
                      void triggerSave()
                    }
                  }
                }
              } catch {}
            }
            contents.debugger.on('message', onDebuggerMessage)
            const refresh = () => {
              if (contents.isDestroyed() || tab.hasPushedAuthUpdate) return
              const pageUrl = contents.getURL()
              try { if (!platformDef.origins.includes(new URL(pageUrl).origin)) return } catch { return }
              let reqScript = null
              if (platformDef.identityRequest) {
                reqScript = 'fetch(' + JSON.stringify(platformDef.identityRequest) + ', { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)'
              } else if (platformKey === 'kuaishou') {
                reqScript = 'fetch("https://cp.kuaishou.com/rest/cp/creator/pc/home/userInfo", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", cache: "no-store", body: "{}", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)'
              } else if (platformKey === 'shipinhao') {
                reqScript = 'fetch("https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/auth/auth_data", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", cache: "no-store", body: JSON.stringify({ timestamp: String(Date.now()), _log_finder_uin: "", _log_finder_id: "", rawKeyBuff: null, pluginSessionId: null, scene: 7, reqScene: 7 }), signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)'
              } else if (platformKey === 'douyin') {
                reqScript = 'fetch("https://creator.douyin.com/media/user/info", { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)'
              }
              if (reqScript) {
                void contents.executeJavaScript(reqScript).catch(() => {})
              }
            }
            contents.on('did-finish-load', refresh)
            contents.once('destroyed', () => contents.removeListener('did-finish-load', refresh))
            refresh()
          }
        } catch (e) {
          console.warn('[平台会话主动观察启动提示]', e?.message || e)
        }
      })()
    }
  }

  handle('environments:prepare-launch-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'environments.prepareLaunch')
      const prep = encryptedLaunchRequests.prepare(event.sender, req)
      return createResponseEnvelope(true, prep, 'SUCCESS', '生成启动准备参数成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'ENV_PREPARE_LAUNCH_ERROR', err.message || '生成启动准备参数失败。', null, req?.traceId)
    }
  })
  handle('environments:launch-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'environments.launch')
      const raw = await executeLaunchEncrypted(event, req)
      if (!raw?.ok) {
        return createErrorEnvelope('ENV_LAUNCH_FAILED', raw?.error || '环境启动失败。', null, req?.traceId)
      }
      const { ok, error, ...data } = raw
      return createResponseEnvelope(true, data, 'SUCCESS', '环境启动成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'ENV_LAUNCH_ERROR', err.message || '环境启动失败。', null, req?.traceId)
    }
  })
  handle('application:prepare-launch', async (event, payload) => ({ ok: true, ...encryptedLaunchRequests.prepare(event.sender, payload) }))
  handle('ai-create:generate', (event, input) => executeAiRequest(event, input))
  handle('ai-create:generate-chatgpt-image', (event, input) => executeChatGPTImageRequest(event, input))
  handle('ai-create:read-article', (event, input) => executeAiRequest(event, input, true))
  handle('ai-create:delete-conversation', (event, input) => executeDeleteConversation(event, input))
  handle('ai-create:delete-chatgpt-conversation', (event, input) => executeDeleteChatGPTConversation(event, input))
  async function executeDeleteConversation (event, input) {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以调用创作功能。')
    if (!mediaPublishHost?.available) throw new MediaClientError('CAPABILITY_UNAVAILABLE', '创作能力尚未就绪。')
    if (typeof input?.conversationId !== 'string' || !/^[a-zA-Z0-9]{6,40}$/.test(input.conversationId)) throw new MediaClientError('INVALID_INPUT', '待删除的会话编号无效。')
    const { profile } = encryptedLaunchRequests.consume(event.sender, input)
    let url
    try { url = new URL(profile.url) } catch {}
    if (url?.protocol !== 'https:' || url.port || !['doubao.com', 'www.doubao.com'].includes(url.hostname) || !Array.isArray(profile.session?.cookies)) throw new MediaClientError('INVALID_INPUT', '请选择已保存登录状态的豆包账号。')
    const now = Date.now() / 1000
    const cookie = profile.session.cookies.filter(item => {
      const domain = String(item.domain || '').toLowerCase()
      const target = 'www.doubao.com'
      const path = item.path || '/'
      return (domain.replace(/^\./, '') === target || (domain === '.doubao.com' && item.hostOnly !== true) || (domain === 'doubao.com' && item.hostOnly === false)) &&
        (!item.expirationDate || item.expirationDate > now) &&
        (path === '/' || '/chat/completion' === path || '/chat/completion'.startsWith(path.endsWith('/') ? path : path + '/')) &&
        typeof item.name === 'string' && /^[\w!#$%&'*+.^|~-]+$/.test(item.name) &&
        typeof item.value === 'string' && !/[;\r\n]/.test(item.value)
    }).sort((a, b) => (b.path?.length || 0) - (a.path?.length || 0)).map(item => item.name + '=' + item.value).join('; ')
    if (!cookie) throw new MediaClientError('AUTH_EXPIRED', '豆包登录状态为空，请重新授权。')
    return await mediaPublishHost.deleteDoubaoConversation({ cookie, conversationId: input.conversationId })
  }
  async function executeDeleteChatGPTConversation (event, input) {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以调用创作功能。')
    if (typeof input?.conversationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.conversationId)) throw new MediaClientError('INVALID_INPUT', '待删除的 ChatGPT 会话编号无效。')
    const previousActiveId = tabBrowser.activeId
    const launch = await executeLaunchEncrypted(event, { ...input, capabilities: [], allowedOrigins: ['https://chatgpt.com'] })
    if (!launch?.ok || typeof launch.environmentId !== 'string' || typeof launch.tabId !== 'string') throw new MediaClientError('ENV_LAUNCH_FAILED', launch?.error || '无法打开 ChatGPT 账号以清理临时会话。')
    const environment = environmentRepository.get(launch.environmentId)
    if (!environment) throw new MediaClientError('ENVIRONMENT_NOT_FOUND', 'ChatGPT 浏览器环境不存在，请重新选择账号。')
    let tabId
    try {
      if (launch.reused) {
        const policy = capabilityRegistry.normalize({ capabilities: [], allowedOrigins: ['https://chatgpt.com'] })
        tabId = (await tabBrowser.openPage(environment, randomUUID(), 'https://chatgpt.com/', policy, undefined, { waitForPageLoad: false })).tabId
      } else {
        tabId = launch.tabId
        await tabBrowser.navigate({ id: tabId, url: 'https://chatgpt.com/', action: 'load' })
      }
      const tab = tabBrowser.getTab(tabId)
      if (!tab?.view?.webContents) throw new MediaClientError('TAB_UNAVAILABLE', 'ChatGPT 页面未能打开，请重试。')
      let pageUrl
      try { pageUrl = new URL(tab.view.webContents.getURL()) } catch { throw new MediaClientError('TAB_UNAVAILABLE', 'ChatGPT 页面尚未完成加载，请稍后重试。') }
      if (pageUrl.protocol !== 'https:' || pageUrl.port || !['chatgpt.com', 'chat.openai.com'].includes(pageUrl.hostname)) throw new MediaClientError('INVALID_INPUT', '所选账号不是 ChatGPT 网站账号。')
      tabBrowser.select(tabId)
      const browser = new ChatGPTImageBrowser({ webContents: tab.view.webContents, humanoidClick, humanoidType })
      if (!await browser.deleteConversation(input.conversationId)) throw new MediaClientError('DELETE_FAILED', 'ChatGPT 未确认删除本次临时会话。')
      return { ok: true, data: { deleted: true } }
    } finally {
      if (tabId && tabBrowser.getTab(tabId)) await tabBrowser.close(tabId).catch(() => {})
      if (!launch.reused) await tabBrowser.closeEnvironment(launch.environmentId).catch(() => {})
      if (previousActiveId && tabBrowser.getTab(previousActiveId)) tabBrowser.select(previousActiveId)
      else tabBrowser.selectDashboard()
    }
  }
  async function executeChatGPTImageRequest (event, input) {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以调用创作功能。')
    if (input?.kind !== 'image' || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 10000) throw new MediaClientError('INVALID_INPUT', '请输入一万字以内的图片创作要求。')
    const previousActiveId = tabBrowser.activeId
    const launch = await executeLaunchEncrypted(event, { ...input, capabilities: [], allowedOrigins: ['https://chatgpt.com'] })
    if (!launch?.ok || typeof launch.environmentId !== 'string' || typeof launch.tabId !== 'string') throw new MediaClientError('ENV_LAUNCH_FAILED', launch?.error || '无法打开 ChatGPT 账号，请检查登录状态后重试。')
    const environment = environmentRepository.get(launch.environmentId)
    if (!environment) throw new MediaClientError('ENVIRONMENT_NOT_FOUND', 'ChatGPT 浏览器环境不存在，请重新选择账号。')
    const policy = capabilityRegistry.normalize({ capabilities: [], allowedOrigins: ['https://chatgpt.com'] })
    let temporaryTabId
    let result
    try {
      if (launch.reused) {
        const opened = await tabBrowser.openPage(environment, randomUUID(), 'https://chatgpt.com/', policy, undefined, { waitForPageLoad: false })
        temporaryTabId = opened.tabId
      } else {
        temporaryTabId = launch.tabId
        await tabBrowser.navigate({ id: temporaryTabId, url: 'https://chatgpt.com/', action: 'load' })
      }
      const tab = tabBrowser.getTab(temporaryTabId)
      if (!tab?.view?.webContents) throw new MediaClientError('TAB_UNAVAILABLE', 'ChatGPT 页面未能打开，请重试。')
      let pageUrl
      try { pageUrl = new URL(tab.view.webContents.getURL()) } catch { throw new MediaClientError('TAB_UNAVAILABLE', 'ChatGPT 页面尚未完成加载，请稍后重试。') }
      if (pageUrl.protocol !== 'https:' || pageUrl.port || !['chatgpt.com', 'chat.openai.com'].includes(pageUrl.hostname)) throw new MediaClientError('INVALID_INPUT', '所选账号不是 ChatGPT 网站账号。')
      tabBrowser.select(temporaryTabId)
      const browser = new ChatGPTImageBrowser({ webContents: tab.view.webContents, humanoidClick, humanoidType })
      const generated = await browser.generate({ prompt: input.prompt.trim(), timeoutMs: 600000, onEvent: progress => { if (input.stream === true && !event.sender.isDestroyed()) event.sender.send('ai-create:chatgpt-event', progress) } })
      if (!generated.images.length) throw new MediaClientError('INCOMPLETE_RESPONSE', 'ChatGPT 没有返回可用图片。')
      const cookies = await tab.view.webContents.session.cookies.get({ url: 'https://chatgpt.com' })
      const cookie = cookies.filter(item => typeof item.name === 'string' && typeof item.value === 'string' && !/[;\r\n]/.test(item.value)).map(item => item.name + '=' + item.value).join('; ')
      let images = generated.images
      if (cookie && mediaPublishHost?.available) {
        try {
          const assets = await mediaPublishHost.readChatGPTImages({ cookie, conversationId: generated.conversationId })
          if (assets?.ok && Array.isArray(assets.data?.images) && assets.data.images.length) {
            images = assets.data.images.map(image => {
              const url = `data:${image.mimeType};base64,${image.base64}`
              return { id: `chatgpt-${image.id}`, url, originalUrl: url, previewUrl: url }
            })
          }
        } catch {}
      }
      if (input.stream === true && !event.sender.isDestroyed()) for (const image of images) event.sender.send('ai-create:chatgpt-event', { type: 'image', image })
      let deleted = false
      if (cookie && mediaPublishHost?.available) {
        try {
          const cleanup = await mediaPublishHost.deleteChatGPTConversation({ cookie, conversationId: generated.conversationId })
          deleted = cleanup?.ok === true && cleanup?.data?.deleted === true
        } catch {}
      }
      if (!deleted) deleted = await browser.deleteConversation(generated.conversationId)
      if (!deleted && !event.sender.isDestroyed()) event.sender.send('ai-create:chatgpt-event', { type: 'progress', message: '图片已取回，但 ChatGPT 未确认删除临时会话。' })
      result = {
        platform: 'chatgpt', text: '', images, music: [], conversationDeleted: deleted,
        ...deleted ? {} : { conversation: { id: generated.conversationId } }
      }
    } finally {
      if (temporaryTabId && tabBrowser.getTab(temporaryTabId)) await tabBrowser.close(temporaryTabId).catch(() => {})
      if (!launch.reused) await tabBrowser.closeEnvironment(launch.environmentId).catch(() => {})
      if (previousActiveId && tabBrowser.getTab(previousActiveId)) tabBrowser.select(previousActiveId)
      else tabBrowser.selectDashboard()
    }
    return { ok: true, data: result }
  }
  async function executeAiRequest (event, input, readArticle = false) {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以调用创作功能。')
    if (!mediaPublishHost?.available) throw new MediaClientError('CAPABILITY_UNAVAILABLE', '创作能力尚未就绪。')
    if (readArticle) {
      if (typeof input?.artifactId !== 'string' || !/^[a-zA-Z0-9]{10,100}$/.test(input.artifactId)) throw new MediaClientError('INVALID_INPUT', '文章附件编号无效。')
    } else if (!['text', 'image', 'music'].includes(input?.kind) || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 10000) throw new MediaClientError('INVALID_INPUT', '请输入一万字以内的创作要求。')
    const { profile } = encryptedLaunchRequests.consume(event.sender, input)
    let url
    try { url = new URL(profile.url) } catch {}
    if (url?.protocol !== 'https:' || url.port || !['doubao.com', 'www.doubao.com'].includes(url.hostname) || !Array.isArray(profile.session?.cookies)) throw new MediaClientError('INVALID_INPUT', '请选择已保存登录状态的豆包账号。')
    const now = Date.now() / 1000
    const cookie = profile.session.cookies.filter(item => {
      const domain = String(item.domain || '').toLowerCase()
      const target = 'www.doubao.com'
      const path = item.path || '/'
      return (domain.replace(/^\./, '') === target || (domain === '.doubao.com' && item.hostOnly !== true) || (domain === 'doubao.com' && item.hostOnly === false)) &&
        (!item.expirationDate || item.expirationDate > now) &&
        (path === '/' || '/chat/completion' === path || '/chat/completion'.startsWith(path.endsWith('/') ? path : path + '/')) &&
        typeof item.name === 'string' && /^[\w!#$%&'*+.^|~-]+$/.test(item.name) &&
        typeof item.value === 'string' && !/[;\r\n]/.test(item.value)
    }).sort((a, b) => (b.path?.length || 0) - (a.path?.length || 0)).map(item => item.name + '=' + item.value).join('; ')
    if (!cookie) throw new MediaClientError('AUTH_EXPIRED', '豆包登录状态为空，请重新授权。')
    return await mediaPublishHost.generateAi({ kind: readArticle ? 'article' : input.kind, prompt: readArticle ? '' : input.prompt, ...(readArticle ? { artifactId: input.artifactId } : {}), cookie, stream: input.stream === true }, progress => { if (!event.sender.isDestroyed()) event.sender.send('ai-create:event', progress) })
  }
  handle('ai-create:image', async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以导入创作图片。')
    const url = new URL(input?.url)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !/^p\d+-flow-imagex-sign\.byteimg\.com$/.test(url.hostname) || !/^\/tos-cn-[\w-]+\/rc_gen_image\//.test(url.pathname)) throw new MediaClientError('INVALID_INPUT', '图片地址无效。')
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
    const mime = response.headers.get('content-type')?.split(';')[0]
    if (!response.ok || !['image/png', 'image/jpeg', 'image/webp'].includes(mime) || !response.body) throw new MediaClientError('INVALID_INPUT', '无法读取生成图片，请检查图片是否过期。')
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 20 * 1024 * 1024) throw new MediaClientError('INVALID_INPUT', '生成图片超过二十兆字节。')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    return { ok: true, data: { mime, bytes: new Uint8Array(Buffer.concat(chunks)) } }
  })
  handle('ai-create:media', async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以下载创作文件。')
    let url
    try { url = new URL(input?.url) } catch { throw new MediaClientError('INVALID_INPUT', '创作文件地址无效。') }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !/(?:^|\.)(?:byteimg|byteaudio|bytedance|doubao|douyinpic|douyinvod)\.com$/i.test(url.hostname)) throw new MediaClientError('INVALID_INPUT', '创作文件来源不受支持。')
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60000) })
    const mime = response.headers.get('content-type')?.split(';')[0]?.toLowerCase()
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/webm']
    if (!response.ok || !allowed.includes(mime) || !response.body) throw new MediaClientError('INVALID_INPUT', '无法读取创作文件，请检查文件是否已过期。')
    const reader = response.body.getReader(), chunks = []
    let size = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 50 * 1024 * 1024) throw new MediaClientError('INVALID_INPUT', '创作文件超过五十兆字节。')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    return { ok: true, data: { mime, bytes: new Uint8Array(Buffer.concat(chunks)) } }
  })
  handle('ai-create:download-media', async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以保存创作文件。')
    let url
    try { url = new URL(input?.url) } catch { throw new MediaClientError('INVALID_INPUT', '创作文件地址无效。') }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !/(?:^|\.)(?:byteimg|byteaudio|bytedance|doubao|douyinpic|douyinvod)\.com$/i.test(url.hostname)) throw new MediaClientError('INVALID_INPUT', '创作文件来源不受支持。')
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60000) })
    const mime = response.headers.get('content-type')?.split(';')[0]?.toLowerCase()
    const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/webm': 'webm' }
    if (!response.ok || !extensions[mime] || !response.body) throw new MediaClientError('INVALID_INPUT', '无法读取创作文件，请检查文件是否已过期。')
    const reader = response.body.getReader(), chunks = []
    let size = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 50 * 1024 * 1024) throw new MediaClientError('INVALID_INPUT', '创作文件超过五十兆字节。')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    const requested = (typeof input?.filename === 'string' ? input.filename : '豆包创作').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '').replace(/\.[^.]+$/, '').trim().slice(0, 100) || '豆包创作'
    const directory = app.getPath('downloads'), bytes = Buffer.concat(chunks)
    let savedName = ''
    for (let index = 0; index < 100; index++) {
      const name = `${requested}${index ? ` (${index})` : ''}.${extensions[mime]}`
      let handle
      try {
        handle = await fs.open(path.join(directory, name), 'wx', 0o600)
        await handle.writeFile(bytes)
        savedName = name
        break
      } catch (error) {
        if (handle) { await handle.close().catch(() => {}); await fs.unlink(path.join(directory, name)).catch(() => {}) }
        if (error.code !== 'EEXIST') throw new MediaClientError('DOWNLOAD_FAILED', '创作文件无法保存到下载目录，请检查磁盘空间和权限。')
      } finally { await handle?.close().catch(() => {}) }
    }
    if (!savedName) throw new MediaClientError('DOWNLOAD_FAILED', '同名文件过多，请先整理下载目录后重试。')
    return { ok: true, data: { fileName: savedName } }
  })

  handle('media:download-online-resource', async (event, input) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new MediaClientError('PERMISSION_DENIED', '只有固定首页可以下载或保存本地资源。')
    try {
      const directory = path.join(app.getPath('userData'), 'media-assets')
      await fs.mkdir(directory, { recursive: true })

      let buffer
      let mime = ''
      let ext = 'png'
      const extensions = {
        'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
        'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
        'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/webm': 'webm',
        'video/mp4': 'mp4', 'video/webm': 'webm'
      }

      if (typeof input?.base64 === 'string' && input.base64.trim()) {
        buffer = Buffer.from(input.base64.trim(), 'base64')
        mime = typeof input?.mimeType === 'string' ? input.mimeType.toLowerCase() : 'image/png'
        ext = extensions[mime] || 'png'
      } else {
        const urlStr = typeof input?.url === 'string' ? input.url.trim() : ''
        if (!urlStr) throw new MediaClientError('INVALID_INPUT', '请提供有效的在线资源 URL 地址。')
        let parsedUrl
        try { parsedUrl = new URL(urlStr) } catch { throw new MediaClientError('INVALID_INPUT', '资源地址格式无效。') }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new MediaClientError('INVALID_INPUT', '只支持 HTTP/HTTPS 协议资源。')

        const response = await fetch(parsedUrl, { redirect: 'follow', signal: AbortSignal.timeout(60000) })
        if (!response.ok) throw new MediaClientError('DOWNLOAD_FAILED', `下载资源失败: HTTP ${response.status}`)
        mime = (response.headers.get('content-type')?.split(';')[0] || '').toLowerCase()
        ext = extensions[mime] || path.extname(parsedUrl.pathname).replace(/^\./, '') || 'png'
        buffer = Buffer.from(await response.arrayBuffer())
      }

      if (buffer.byteLength > 100 * 1024 * 1024) throw new MediaClientError('INVALID_INPUT', '资源文件不能超过 100 MB。')

      let requested = (typeof input?.filename === 'string' ? input.filename : '').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim()
      if (!requested) {
        requested = `res_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`
      } else if (!path.extname(requested)) {
        requested = `${requested}.${ext}`
      }
      requested = path.basename(requested)

      const localPath = path.join(directory, requested)
      await fs.writeFile(localPath, buffer)
      mediaPublishHost?.allowLocalFile(localPath)

      return {
        ok: true,
        data: {
          localPath,
          fileName: requested,
          byteLength: buffer.byteLength,
          mimeType: mime || 'application/octet-stream',
          url: `local-media://local/?path=${encodeURIComponent(localPath)}`
        }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '下载或保存本地资源失败。' }
    }
  })

  async function executeLaunchEncrypted (event, payload) {
    try {
      assertTrusted(event)
      const { profile: decrypted, reference } = encryptedLaunchRequests.consume(event.sender, payload)
      const isWebsiteAccount = decrypted.type === 'website' || decrypted.platform === 'website' || decrypted.platformKey === 'website' || decrypted.id?.startsWith('web-')
      const targetPlatformKey = !isWebsiteAccount ? (decrypted.platformKey || decrypted.authorization?.platformKey) : null
      if (targetPlatformKey) {
        platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
        const { runtime } = await platformRuntime.load()
        const platform = runtime.catalog.find(item => item.key === targetPlatformKey)
        if (!platform) throw new ProfileValidationError('客户端能力包尚未支持此平台，请更新平台能力。')
        decrypted.url = decrypted.authorization ? 'about:blank' : platform.url
        if (decrypted.session) decrypted.session.origins = [...platform.origins]
      }
      const profile = createProfileRecord(decrypted)
      const freshAuthorization = decrypted.authorization && decrypted.authorization.mode !== 'check' && !decrypted.authorization.expectedUserId
      const launchReference = freshAuthorization ? { ...reference, authorizationOperationId: decrypted.authorization.operationId } : reference
      const nativeId = 'remote-' + require('node:crypto').createHash('sha256').update(JSON.stringify(launchReference)).digest('hex')
      const legacy = !freshAuthorization && environmentRepository.list().find(item => item.profileId === profile.id && (!item.externalReference || JSON.stringify(item.externalReference) === JSON.stringify(reference)))
      profile.id = legacy ? legacy.profileId : nativeId
      // 只有同来源、同团队、同授权任务的本机采集记录才能复用，跨设备仍走云端恢复。
      let localSessionEnvironment = null
      const source = decrypted.localSessionSource
      if (typeof source?.resourceId === 'string' && typeof source.operationId === 'string' && source.operationId) {
        const candidates = environmentRepository.list().filter(item => item.externalReference?.origin === reference.origin && item.externalReference?.scope === reference.scope && item.externalReference?.resourceId === source.resourceId)
        for (const candidate of candidates) {
          try {
            const capture = JSON.parse(await fs.readFile(path.join(candidate.dataDir, 'local-session-capture.json'), 'utf8'))
            if (capture.operationId === source.operationId) { localSessionEnvironment = candidate; break }
          } catch { /* 本机采集记录缺失时按跨设备流程恢复，不猜测登录状态。 */ }
        }
      }
      if (localSessionEnvironment) profile.id = localSessionEnvironment.profileId
      let restoredSession = null
      if (!localSessionEnvironment && decrypted.session !== undefined) {
        try {
          restoredSession = validateSessionSnapshot(decrypted.session)
        } catch (sessionErr) {
          console.warn('[会话恢复] 会话校验未通过，跳过恢复直接打开:', sessionErr?.message || sessionErr)
          restoredSession = null
        }
      }
      // 与环境仓储的本机标识归一化保持一致，远端资源标识仍由 reference 保存。
      profile.fingerprint.id = profile.id
      try {
        if (profile.fingerprint && profile.fingerprint.enabled !== false) {
          assertFingerprintSave(profile.fingerprint, fingerprintRuntime, profile.proxy)
        }
      } catch (fpErr) {
        console.warn('[环境启动] 指纹非严格匹配，继续使用:', fpErr.message)
      }
      let existing = environmentRepository.list().find(item => item.profileId === profile.id)
      if (existing) {
        if (!existing.externalReference) existing = await environmentRepository.update(existing.id, { externalReference: reference })
        const configurationChanged = JSON.stringify(existing.fingerprint) !== JSON.stringify(profile.fingerprint) || JSON.stringify(existing.proxy) !== JSON.stringify(profile.proxy)
        if (configurationChanged && existing.status === 'open') throw new ProfileValidationError('服务端环境配置已变化，请先关闭本机环境后重试。')
        if (configurationChanged || existing.profileName !== profile.name || existing.creationUrl !== profile.url) {
          try {
            existing = await environmentRepository.updateProfile(existing.id, { name: profile.name, creationUrl: profile.url, ...(configurationChanged ? { fingerprint: profile.fingerprint, proxy: profile.proxy } : {}), expectedMetadataRevision: existing.metadataRevision, expectedProfileRevision: existing.profileRevision }, { preserveFingerprint: true })
            tabBrowser.updateEnvironmentProfile(existing)
          } catch (updateErr) {
            console.warn('[环境启动] 更新环境配置跳过:', updateErr?.message || updateErr)
          }
        }
        const tabIds = tabBrowser.tabIdsForEnvironment(existing.id)
        if (tabIds.length) {
          const activeTab = tabBrowser.getTab?.(tabIds[0])
          if (activeTab && !isWebsiteAccount && (decrypted.platformKey || decrypted.platform)) {
            const nextExpected = decrypted.platformUserId || ''
            const nextAccountId = decrypted.id
            if (activeTab.authConfig?.accountId !== nextAccountId || activeTab.authConfig?.expectedUserId !== nextExpected || !activeTab.authConfig) {
              activeTab.authType = 'platform'
              activeTab.hasPushedAuthUpdate = false
              activeTab.authConfig = { type: 'platform', accountId: nextAccountId, platformKey: decrypted.platformKey || decrypted.platform, expectedUserId: nextExpected }
              attachAccountSessionObserver(activeTab.id, activeTab.authConfig)
            }
          }
          if (activeTab && profile.name) {
            activeTab.pinnedTitle = String(profile.name).trim()
            activeTab.title = activeTab.pinnedTitle
            tabBrowser.notify?.()
          }
          if (payload.capabilities !== undefined) tabBrowser.setCapabilities({ ...payload, id: tabIds[0] })
          if (localSessionEnvironment) await tabBrowser.navigate({ id: tabIds[0], url: profile.url, action: 'load' })
          tabBrowser.select(tabIds[0])
          return { ok: true, environmentId: existing.id, tabId: tabIds[0], reused: true }
        }
        const isWebsite = decrypted.platform === 'website' || decrypted.id?.startsWith('web-') || decrypted.type === 'website'
        const authType = isWebsite ? 'custom' : (decrypted.platformKey || decrypted.platform ? 'platform' : null)
        const authConfig = {
          type: authType,
          accountId: decrypted.id,
          platformKey: isWebsite ? null : (decrypted.platformKey || decrypted.platform || null),
          expectedUserId: decrypted.platformUserId || '',
          websiteAccountId: isWebsite ? decrypted.id : null,
          name: profile.name
        }
        const policy = {
          ...capabilityRegistry.normalize({
            capabilities: payload.capabilities ?? ['*'],
            allowedOrigins: payload.allowedOrigins ?? (/^https?:/.test(profile.url) ? [new URL(profile.url).origin] : [])
          }),
          authType,
          authConfig,
          name: profile.name
        }
        const reopenResult = await tabBrowser.reopen(existing.id, policy, restoredSession, { waitForPageLoad: false })
        if (reopenResult.tabId) {
          attachAccountSessionObserver(reopenResult.tabId, authConfig)
        }
        return { ok: true, environmentId: existing.id, ...reopenResult }
      }
      const environment = await environmentRepository.create(profile, profile.url, { preserveFingerprint: true, externalReference: launchReference })
      const isWebsite = decrypted.platform === 'website' || decrypted.id?.startsWith('web-') || decrypted.type === 'website'
      const authType = isWebsite ? 'custom' : (decrypted.platformKey || decrypted.platform ? 'platform' : null)
      const authConfig = {
        type: authType,
        accountId: decrypted.id,
        platformKey: isWebsite ? null : (decrypted.platformKey || decrypted.platform || null),
          expectedUserId: decrypted.platformUserId || '',
        websiteAccountId: isWebsite ? decrypted.id : null,
        name: profile.name
      }
      const policy = {
        ...capabilityRegistry.normalize({
          capabilities: payload.capabilities ?? ['*'],
          allowedOrigins: payload.allowedOrigins ?? (/^https?:/.test(profile.url) ? [new URL(profile.url).origin] : [])
        }),
        authType,
        authConfig,
        name: profile.name
      }
      const openResult = await tabBrowser.openEnvironment(environment, policy, restoredSession, { waitForPageLoad: false })
      if (openResult.tabId) {
        attachAccountSessionObserver(openResult.tabId, authConfig)
      }
      return { ok: true, environmentId: environment.id, ...openResult }
    } catch (error) {
      return { ok: false, error: error instanceof ProfileValidationError ? error.message : '环境启动失败，请检查网络与本机运行时后重试。' }
    }
  }
  handle('application:launch-encrypted', async (event, payload) => executeLaunchEncrypted(event, payload))
  handle('window:action', async (_event, action) => {
    if (action === 'minimize') dashboardWindow.minimize()
    else if (action === 'maximize') { if (dashboardWindow.isMaximized()) dashboardWindow.unmaximize(); else dashboardWindow.maximize() }
    else if (action === 'exit') dashboardWindow.close()
    else if (action === 'downloads') { const error = await shell.openPath(app.getPath('downloads')); if (error) throw new ProfileValidationError('下载目录暂时无法打开。') }
    else if (action === 'tabs-menu') {
      Menu.buildFromTemplate([
        { label: '首页 · 栖界', type: 'checkbox', checked: !tabBrowser.activeId, click: () => tabBrowser.selectDashboard() },
        ...[...tabBrowser.tabs.values()].map((tab, index) => ({ label: `${index + 1}. ${(tab.title || tab.profile?.name || '新标签页').slice(0, 90).replace(/&/g, '&&')}`, type: 'checkbox', checked: tab.id === tabBrowser.activeId, click: () => { if (tabBrowser.tabs.has(tab.id)) tabBrowser.select(tab.id) } }))
      ]).popup({ window: dashboardWindow })
    }
    else if (action === 'menu') {
      Menu.buildFromTemplate([
        { label: '新建标签页', click: () => { void tabBrowser.openOrdinary() } },
        { label: '返回首页', click: () => tabBrowser.selectDashboard() },
        { label: '插件管理', click: () => { void tabBrowser.openExtensions().catch(() => dialog.showMessageBox(dashboardWindow, { type: 'error', message: '插件管理页面暂时无法打开，请重试。' })) } },
        { label: '检查客户端更新', click: () => { void clientUpdater.check().then(state => dialog.showMessageBox(dashboardWindow, { type: state.status === 'error' ? 'error' : 'info', title: '客户端更新', message: state.message, detail: `当前版本：${state.currentVersion}${state.version ? `，更新版本：${state.version}` : ''}` })) } },
        { label: '安装已下载更新', enabled: clientUpdater?.state.status === 'ready', click: () => { void installClientUpdate() } },
        { type: 'separator' },
        { label: '重新加载当前网页', click: () => { void tabBrowser.navigate({ id: tabBrowser.activeId, action: 'reload' }) } },
        { label: '开发者工具', click: () => tabBrowser.openDevTools(tabBrowser.activeId) },
        { type: 'separator' },
        { label: '退出', click: () => dashboardWindow.close() }
      ]).popup({ window: dashboardWindow })
    }
    else throw new ProfileValidationError('窗口操作无效。')
    return { ok: true }
  })
  handle('tabs:ordinary', async () => ({ ok: true, ...await tabBrowser.openOrdinary() }))
  handle('tabs:create-managed', async (_event, payload) => ({ ok: true, ...await tabBrowser.createManaged(payload) }))
  handle('tabs:open-auth', async (event, payload) => {
    if (capabilityRegistry.entries.get(event.sender.id)?.kind !== 'home') throw new ProfileValidationError('只有固定首页可以打开授权标签页。')
    if (!payload || typeof payload !== 'object') throw new ProfileValidationError('请提供有效的授权标签配置。')
    const type = payload.type === 'platform' ? 'platform' : 'custom'
    if (type === 'platform') {
      const prepared = await preparePlatformAuthorization(event.sender, payload)
      platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
      sessionObserver ||= new SessionObserver(tabBrowser)
      const desktop = { capabilities: ['session-document-v1', 'session-account-info-v1'] }
      for (const [method, operation] of Object.entries({ observeSession: 'open', readSession: 'read', readAccountSession: 'accountSession', captureSession: 'capture', closeSession: 'close' })) desktop[method] = async p => {
        try { return { ok: true, ...await sessionObserver[operation](event.sender, operation === 'close' ? p.id : p, operation === 'capture' ? desktop.authorizeCapture : null) } } catch (error) {
          console.error('[平台能力调用失败]', { method, code: error.code || error.name, site: error.stack?.split('\n').slice(1, 4).join(' ') }); throw error
        }
      }
      desktop.refreshIdentity = async () => {
        const policy = desktop.authorizeCapture
        const contents = tabBrowser.getTab(policy.tabId)?.view?.webContents
        if (!contents || !policy.platform.identityRequest || new URL(contents.getURL()).origin !== new URL(policy.platform.url).origin) return
        await contents.executeJavaScript('fetch(' + JSON.stringify(policy.platform.identityRequest) + ', { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)')
      }
      desktop.navigate = async p => { await tabBrowser.navigate({ ...p, action: 'load' }); return { ok: true } }
      const started = await platformRuntime.start(event.sender, { ...payload, ...prepared }, desktop)
      const tab = tabBrowser.tabs?.get?.(prepared.tabId) || null
      if (tab) {
        tab.authType = 'platform'
        tab.showSaveButton = payload.showSaveButton !== false
        if (payload.name && typeof payload.name === 'string' && payload.name.trim()) {
          tab.pinnedTitle = payload.name.trim()
          tab.title = tab.pinnedTitle
        }
        tab.authConfig = { ...payload, type: 'platform', ownerSenderId: event.sender.id, platformJobId: started.id }
        tabBrowser.notify()
      }
      return { ok: true, type: 'platform', tabId: prepared.tabId, ...started }
    } else {
      if (!payload.url || typeof payload.url !== 'string') throw new ProfileValidationError('请提供自定义授权的目标网址。')
      const targetUrl = normalizeUrl(payload.url)
      const policy = tabBrowser.capabilityRegistry.normalize({
        capabilities: payload.capabilities ?? ['*'],
        allowedOrigins: payload.allowedOrigins ?? (/^https?:/.test(targetUrl) ? [new URL(targetUrl).origin] : [])
      })
      const pinnedTitle = payload.name && typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : null
      const showSaveButton = payload.showSaveButton !== false
      let result
      if (payload.environmentId) {
        const environment = environmentRepository.get(payload.environmentId)
        if (!environment) throw new ProfileValidationError('找不到指定的浏览器环境。')
        result = await tabBrowser.openPage(environment, randomUUID(), targetUrl, { ...policy, name: pinnedTitle, authType: 'custom', showSaveButton, authConfig: payload }, undefined, { waitForPageLoad: false })
      } else {
        result = await tabBrowser.openOrdinary(targetUrl, { kind: 'managed', name: pinnedTitle, authType: 'custom', showSaveButton, authConfig: payload, waitForPageLoad: false, ...policy })
      }
      const tab = tabBrowser.tabs?.get?.(result.tabId) || null
      if (tab) {
        tab.authType = 'custom'
        tab.showSaveButton = showSaveButton
        if (pinnedTitle) {
          tab.pinnedTitle = pinnedTitle
          tab.title = pinnedTitle
        }
        tab.authConfig = { ...payload, type: 'custom', ownerSenderId: event.sender.id, websiteAccountId: payload.websiteAccountId || null }
        tabBrowser.notify()
      }
      return { ok: true, type: 'custom', tabId: result.tabId }
    }
  })
  async function saveTabAuth (tabId, manual = false) {
    const id = tabId || tabBrowser.activeId
    if (!id) return null
    const tab = tabBrowser.getTab(id)
    if (!tab) return null
    if (tab.saving) return { ok: true, saving: true }
    tab.saving = true
    tabBrowser.notify()
    try {
      const contents = tab.view?.webContents
      if (!contents || contents.isDestroyed()) return null
      await contents.session.cookies.flushStore()
      const currentUrl = contents.getURL()
      let payload = null

      if (tab.authType === 'platform') {
        let storage = {}
        let identity = null
        let cookies = []
        const job = sessionObserver ? [...sessionObserver.jobs.values()].find(j => j.contents === contents) : null

        if (job) {
          try {
            const readResult = await sessionObserver.read(job.owner, { id: job.id })
            storage = readResult.storage || job.storage || {}
          } catch {}
          const domains = job.origins.map(origin => { try { return new URL(origin).hostname } catch { return '' } }).filter(Boolean)
          const allCookies = await contents.session.cookies.get({})
          cookies = allCookies.filter(c => typeof c.domain === 'string' && domains.some(host => host === c.domain.replace(/^\./, '') || host.endsWith('.' + c.domain.replace(/^\./, ''))))
          if (platformRuntime) {
            try {
              const { rpa } = await platformRuntime.load()
              const platformKey = tab.authConfig?.task?.platformKey || tab.authConfig?.platformKey
              if (rpa && typeof rpa.identity === 'function') {
                for (const res of job.responses || []) {
                  const idn = rpa.identity(platformKey, res.body, res.url)
                  if (idn?.platformUserId) { identity = idn; break }
                }
              }
            } catch {}
          }
        } else {
          try {
            const raw = await contents.executeJavaScript('try { Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])) } catch { ({}) }')
            let pageOrigin = ''
            try {
              const u = new URL(currentUrl)
              if (u.protocol === 'http:' || u.protocol === 'https:') pageOrigin = u.origin
            } catch {}
            if (pageOrigin && raw && typeof raw === 'object' && Object.keys(raw).length > 0) {
              const stringMap = {}
              for (const [k, v] of Object.entries(raw)) {
                if (typeof v === 'string') stringMap[k] = v
                else if (v !== null && v !== undefined) stringMap[k] = String(v)
              }
              storage = { [pageOrigin]: stringMap }
            } else if (raw && typeof raw === 'object') {
              storage = raw
            }
          } catch {}
          cookies = await contents.session.cookies.get({})
        }

        platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
        const { runtime, rpa } = await platformRuntime.load()
        const definition = runtime.catalog.find(item => item.key === (tab.authConfig?.task?.platformKey || tab.authConfig?.platformKey))
        if (!definition) throw new ProfileValidationError('客户端能力包不支持此平台。')
        if (!definition.origins.includes(new URL(currentUrl).origin)) throw new ProfileValidationError('请返回账号所属平台后再保存登录信息。')
        if (definition.accountInfo) {
          try {
            const account = await platformRuntime.getAccountInfo({ platformKey: definition.key, contents, storage })
            if (account?.ok && account.identity?.platformUserId) {
              identity = account.identity
            } else if (!account?.ok) {
              if (manual) throw new Error(account?.error || '账号信息核验未通过')
            }
          } catch (e) {
            if (manual) throw e
            console.warn('[调用getAccountInfo异常]', e?.message || e)
          }
        }
        // 文档身份每次保存前重新读取，避免沿用上次登录身份而覆盖切换后的账号会话。
        // 身份主动核验保底：若未通过监听抓到身份，主动在页面同源上下文内拉取一次，彻底消除首次网络监听的时序竞争
        if (!identity?.platformUserId) {
          try {
            let activeFetchScript = null
            if (definition.identityRequest) {
              const isDoc = Boolean(definition.documentPaths?.length)
              activeFetchScript = '(async () => { try { const response = await fetch(' + JSON.stringify(definition.identityRequest) + ', { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }); return { url: response.url, status: response.status, body: await ' + (isDoc ? 'response.text()' : 'response.json()') + ' } } catch(e) { return null } })()'
            } else if (definition.key === 'kuaishou') {
              activeFetchScript = '(async () => { try { const response = await fetch("https://cp.kuaishou.com/rest/cp/creator/pc/home/userInfo", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", cache: "no-store", body: "{}" }); return { url: response.url, status: response.status, body: await response.json() } } catch(e) { return null } })()'
            } else if (definition.key === 'shipinhao') {
              activeFetchScript = '(async () => { try { const response = await fetch("https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/auth/auth_data", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", cache: "no-store", body: JSON.stringify({ timestamp: String(Date.now()), _log_finder_uin: "", _log_finder_id: "", rawKeyBuff: null, pluginSessionId: null, scene: 7, reqScene: 7 }) }); return { url: response.url, status: response.status, body: await response.json() } } catch(e) { return null } })()'
            } else if (definition.key === 'douyin') {
              activeFetchScript = '(async () => { try { const response = await fetch("https://creator.douyin.com/media/user/info", { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }); return { url: response.url, status: response.status, body: await response.json() } } catch(e) { return null } })()'
            }
            if (activeFetchScript) {
              const res = await contents.executeJavaScript(activeFetchScript)
              if (res?.body) {
                let body = res.body
                if (typeof body === 'string' && !definition.documentPaths?.length) {
                  try { body = JSON.parse(body) } catch {}
                }
                const idn = rpa.identity(definition.key, body, res.url)
                if (idn?.platformUserId) identity = idn
              }
            }
          } catch (e) {
            console.warn('[身份主动核验保底异常]', e?.message || e)
          }
        }
        if (!identity?.platformUserId) throw new ProfileValidationError('尚未确认当前登录账号，请等待平台登录完成后重试。')
        if (tab.authConfig?.expectedUserId && identity.platformUserId !== tab.authConfig.expectedUserId) throw new ProfileValidationError('当前登录账号与原账号不一致，未更新登录信息。')
        await contents.session.cookies.flushStore()
        cookies = await contents.session.cookies.get({})
        cookies = cookies.filter(cookie => definition.origins.some(origin => { const host = new URL(origin).hostname; const domain = cookie.domain?.replace(/^\./, ''); return domain && (host === domain || host.endsWith('.' + domain)) }))
        storage = Object.fromEntries(Object.entries(storage).filter(([origin]) => definition.origins.includes(origin)).map(([origin, values]) => [origin, Object.fromEntries(Object.entries(values).filter(([key]) => definition.storageKeys.includes(key)))]))
        if (!cookies.length) throw new ProfileValidationError('尚未取得有效登录信息，请完成登录后重试。')

        payload = {
          type: 'platform',
          manual,
          tabId: tab.id,
          accountId: tab.authConfig?.accountId || null,
          name: tab.pinnedTitle || tab.title,
          platformKey: tab.authConfig?.task?.platformKey || tab.authConfig?.platformKey || null,
          url: currentUrl,
          identity,
          cookies: cookies.map(c => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            secure: Boolean(c.secure),
            httpOnly: Boolean(c.httpOnly),
            sameSite: c.sameSite || 'unspecified',
            expirationDate: c.expirationDate
          })),
          storage,
          timestamp: Date.now()
        }
      } else {
        const customHosts = new Set()
        const addHostWithRelated = rawUrl => {
          if (!rawUrl || typeof rawUrl !== 'string') return
          try {
            const h = new URL(rawUrl).hostname.toLowerCase()
            if (!h) return
            customHosts.add(h)
            if (h === 'chatgpt.com' || h.endsWith('.chatgpt.com') || h === 'openai.com' || h.endsWith('.openai.com')) {
              for (const related of ['chatgpt.com', 'chat.openai.com', 'openai.com', 'auth.openai.com', 'auth0.openai.com']) {
                customHosts.add(related)
              }
            }
          } catch {}
        }
        addHostWithRelated(currentUrl)
        addHostWithRelated(tab.authConfig?.url)
        let cookies = []
        try {
          const all = await contents.session.cookies.get({})
          cookies = all.filter(c => {
            if (!c?.domain || !c?.name?.trim()) return false
            if (c.partitionKey !== undefined && c.partitionKey !== null) return false
            const d = c.domain.replace(/^\./, '').toLowerCase()
            for (const host of customHosts) {
              if (host === d || host.endsWith('.' + d) || d.endsWith('.' + host)) return true
            }
            return false
          })
          if (!cookies.length) {
            cookies = (await contents.session.cookies.get({ url: currentUrl })).filter(c => c?.name?.trim() && (c.partitionKey === undefined || c.partitionKey === null))
          }
        } catch {
          cookies = (await contents.session.cookies.get({})).filter(c => c?.name?.trim() && (c.partitionKey === undefined || c.partitionKey === null))
        }
        let storage = {}
        try {
          const pageOrigin = new URL(currentUrl).origin
          if (pageOrigin && pageOrigin.startsWith('https://')) {
            const rawStorage = await contents.executeJavaScript('try { Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])) } catch { ({}) }')
            if (rawStorage && typeof rawStorage === 'object') {
              const stringMap = {}
              let totalBytes = 0
              for (const [k, v] of Object.entries(rawStorage)) {
                if (typeof k !== 'string' || k.length > 512) continue
                const strVal = typeof v === 'string' ? v : (v !== null && v !== undefined ? String(v) : '')
                totalBytes += k.length + strVal.length
                if (totalBytes > 120000) break
                stringMap[k] = strVal
              }
              if (Object.keys(stringMap).length > 0) storage = { [pageOrigin]: stringMap }
            }
          }
        } catch {}
        payload = {
          type: 'custom',
          manual,
          tabId: tab.id,
          accountId: tab.authConfig?.accountId || tab.authConfig?.websiteAccountId || null,
          websiteAccountId: tab.authConfig?.websiteAccountId || tab.authConfig?.accountId || null,
          name: tab.pinnedTitle || tab.title,
          url: currentUrl,
          cookies: cookies.map(c => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            secure: Boolean(c.secure),
            httpOnly: Boolean(c.httpOnly),
            sameSite: c.sameSite || 'unspecified',
            expirationDate: c.expirationDate
          })),
          storage,
          timestamp: Date.now()
        }
      }

      const captureAccountId = payload?.websiteAccountId || payload?.accountId
      if (tab.dataDir && captureAccountId && Array.isArray(payload?.cookies) && payload.cookies.length > 0) {
        try {
          await fs.writeFile(path.join(tab.dataDir, 'local-session-capture.json'), JSON.stringify({ operationId: captureAccountId }), { encoding: 'utf8', mode: 0o600 })
        } catch {}
      }

      if (dashboardView && !dashboardView.webContents.isDestroyed()) {
        dashboardView.webContents.send('authorization:saved', payload)
      }
      if (dashboardWindow && !dashboardWindow.webContents.isDestroyed()) {
        dashboardWindow.webContents.send('authorization:saved', payload)
      }
      if (tab.authConfig?.ownerSenderId) {
        const sender = webContents.fromId(tab.authConfig.ownerSenderId)
        if (sender && !sender.isDestroyed() && sender !== dashboardView?.webContents && sender !== dashboardWindow?.webContents) {
          sender.send('authorization:saved', payload)
        }
      }
      return { ok: true, data: payload }
    } catch (error) {
      if (manual) throw error instanceof ProfileValidationError ? error : new ProfileValidationError('登录信息保存未完成，请检查平台页面和网络后重试。')
      return null
    } finally {
      tab.saving = false
      tabBrowser.notify()
    }
  }

  handle('tabs:save-auth', async (event, tabId) => {
    const id = tabId || tabBrowser.activeId
    if (!id) throw new ProfileValidationError('未选择需要保存的标签页。')
    const result = await saveTabAuth(id, true)
    if (!result) throw new ProfileValidationError('保存授权数据失败：网页已关闭或未找到。')
    return result
  })
  handle('tabs:set-capabilities', async (_event, payload) => ({ ok: true, policy: tabBrowser.setCapabilities(payload) }))
  handle('tabs:list-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.list')
      const snapshot = tabBrowser.snapshot()
      return createResponseEnvelope(true, snapshot, 'SUCCESS', '获取标签页列表成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_LIST_ERROR', err.message || '获取标签页列表失败。', null, req?.traceId)
    }
  })
  handle('tabs:select-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.select')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供标签标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      tabBrowser.select(req.id)
      return createResponseEnvelope(true, undefined, 'SUCCESS', '切换标签页成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_SELECT_ERROR', err.message || '切换标签页失败。', null, req?.traceId)
    }
  })
  handle('tabs:close-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.close')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供标签标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      const tab = tabBrowser.getTab(req.id)
      if (tab && !tab.loading && !tab.view?.webContents?.isLoading() && (!tab.hasPushedAuthUpdate || tab.authType === 'custom') && (tab.authType === 'platform' || tab.authType === 'custom') && (tab.authConfig?.accountId || tab.authConfig?.websiteAccountId)) {
        tab.hasPushedAuthUpdate = true
        try {
          await Promise.race([
            saveTabAuth(req.id),
            new Promise(resolve => setTimeout(resolve, 800))
          ])
        } catch {}
      }
      await tabBrowser.close(req.id)
      notifyBusiness('environments:changed')
      return createResponseEnvelope(true, undefined, 'SUCCESS', '关闭标签页成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_CLOSE_ERROR', err.message || '关闭标签页失败。', null, req?.traceId)
    }
  })
  handle('tabs:navigate-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.navigate')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供标签标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      if (!req?.url || typeof req.url !== 'string') {
        const err = new Error('必须提供目标地址 url。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      await tabBrowser.navigate({ id: req.id, url: req.url, action: req.action || 'load' })
      notifyBusiness('environments:changed')
      return createResponseEnvelope(true, undefined, 'SUCCESS', '导航成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_NAVIGATE_ERROR', err.message || '导航失败。', null, req?.traceId)
    }
  })
  handle('tabs:create-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.create')
      let res
      if (req?.managed) {
        res = await tabBrowser.createManaged(req)
      } else {
        res = await tabBrowser.openOrdinary(req?.url)
      }
      return createResponseEnvelope(true, { tabId: res.tabId }, 'SUCCESS', '创建标签页成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_CREATE_ERROR', err.message || '创建标签页失败。', null, req?.traceId)
    }
  })
  handle('tabs:open-devtools', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.openDevTools')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供标签标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      tabBrowser.openDevTools(req.id)
      return createResponseEnvelope(true, undefined, 'SUCCESS', '打开开发者工具成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_DEVTOOLS_ERROR', err.message || '打开开发者工具失败。', null, req?.traceId)
    }
  })
  handle('tabs:dashboard-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'tabs.dashboard')
      if (!dashboardWindow || dashboardWindow.isDestroyed()) await createDashboard()
      tabBrowser.selectDashboard()
      dashboardWindow?.show()
      dashboardWindow?.focus()
      return createResponseEnvelope(true, undefined, 'SUCCESS', '返回工作台成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'TABS_DASHBOARD_ERROR', err.message || '返回工作台失败。', null, req?.traceId)
    }
  })
  for (const action of ['list', 'select', 'close', 'reorder', 'navigate', 'new-page', 'devtools', 'dashboard']) {
    handle(`tabs:${action}`, async (event, payload) => {
      try {
        assertTrusted(event)
        let actionResult = {}
        if (action === 'select') tabBrowser.select(payload)
        if (action === 'reorder') tabBrowser.reorder(payload)
        if (action === 'close') {
          const tab = tabBrowser.getTab(payload)
          if (tab && !tab.loading && !tab.view?.webContents?.isLoading() && (!tab.hasPushedAuthUpdate || tab.authType === 'custom') && (tab.authType === 'platform' || tab.authType === 'custom') && (tab.authConfig?.accountId || tab.authConfig?.websiteAccountId)) {
            tab.hasPushedAuthUpdate = true
            try {
              await Promise.race([
                saveTabAuth(payload),
                new Promise(resolve => setTimeout(resolve, 800))
              ])
            } catch {}
          }
          await tabBrowser.close(payload)
          notifyBusiness('environments:changed')
        }
        if (action === 'navigate') {
          await tabBrowser.navigate({ action: 'load', ...payload })
          notifyBusiness('environments:changed')
        }
        if (action === 'devtools') tabBrowser.openDevTools(payload)
        if (action === 'new-page') {
          actionResult = await tabBrowser.openPageTab(payload?.environmentId, payload?.url)
          notifyBusiness('environments:changed')
        }
        if (action === 'dashboard') {
          if (!dashboardWindow || dashboardWindow.isDestroyed()) await createDashboard()
          tabBrowser.selectDashboard()
          dashboardWindow.show()
          dashboardWindow.focus()
        }
        return { ok: true, ...actionResult, ...tabBrowser.snapshot() }
      } catch (error) {
        return errorResult('操作标签', error, '标签操作失败，请重试。')
      }
    })
  }
  handle('presets:list', async event => {
    try {
      assertTrusted(event)
      return { ok: true, presets: getPresetTemplates() }
    } catch (error) {
      return errorResult('读取预设模板', error, '读取预设模板失败。')
    }
  })

  handle('proxy:detect-ip', async (event, options) => {
    try {
      assertTrusted(event)
      const data = await detectExitIp(options)
      return { ok: true, data }
    } catch (error) {
      return errorResult('探测出口IP', error, error?.message || '探测公网出口 IP 失败。')
    }
  })

  handle('proxy:align-geo', async (event, payload) => {
    try {
      assertTrusted(event)
      const { profile, proxy, timeout } = payload || {}
      const geoInfo = await detectExitIp({ proxy, timeout })
      const aligned = alignFingerprintWithGeo(profile, geoInfo)
      return { ok: true, geoInfo, aligned }
    } catch (error) {
      return errorResult('对齐代理地理环境', error, error?.message || '探测代理或对齐地理环境失败。')
    }
  })

  handle('profiles:randomHardware', async (event, options) => {
    try {
      assertTrusted(event)
      const platform = options?.platform || (process.platform === 'darwin' ? 'MacIntel' : process.platform === 'linux' ? 'Linux x86_64' : 'Win32')
      throw new ProfileValidationError('浏览器基座不生成业务指纹，请由接入应用生成并提供参数。')
    } catch (error) {
      return errorResult('生成自洽硬件指纹', error, '生成自洽硬件指纹失败。')
    }
  })

  handle('actions:click', async (event, payload) => {
    try {
      assertTrusted(event)
      const tabId = payload?.tabId || tabBrowser?.activeId
      const tab = tabBrowser?.getTab(tabId)
      if (!tab) throw new ProfileValidationError('未找到指定或激活的标签页。')
      const target = payload.selector || { x: Number(payload.x), y: Number(payload.y) }
      await humanoidClick(tab.view.webContents, target, payload.options)
      return { ok: true }
    } catch (error) {
      return errorResult('拟人化点击', error, '拟人化点击执行失败。')
    }
  })

  handle('actions:type', async (event, payload) => {
    try {
      assertTrusted(event)
      const tabId = payload?.tabId || tabBrowser?.activeId
      const tab = tabBrowser?.getTab(tabId)
      if (!tab) throw new ProfileValidationError('未找到指定或激活的标签页。')
      if (typeof payload?.text !== 'string') throw new ProfileValidationError('输入文本无效。')
      await humanoidType(tab.view.webContents, payload.text, payload.options)
      return { ok: true }
    } catch (error) {
      return errorResult('拟人化打字', error, '拟人化打字执行失败。')
    }
  })

  handle('actions:ime-type', async (event, payload) => {
    try {
      assertTrusted(event)
      const tabId = payload?.tabId || tabBrowser?.activeId
      const tab = tabBrowser?.getTab(tabId)
      if (!tab) throw new ProfileValidationError('未找到指定或激活的标签页。')
      if (typeof payload?.text !== 'string') throw new ProfileValidationError('输入文本无效。')
      await humanoidImeType(tab.view.webContents, payload.text, payload.options)
      return { ok: true }
    } catch (error) {
      return errorResult('拟人化IME输入', error, '拟人化 IME 输入法组词上屏失败。')
    }
  })

  handle('actions:scroll', async (event, payload) => {
    try {
      assertTrusted(event)
      const tabId = payload?.tabId || tabBrowser?.activeId
      const tab = tabBrowser?.getTab(tabId)
      if (!tab) throw new ProfileValidationError('未找到指定或激活的标签页。')
      await humanoidScroll(tab.view.webContents, payload)
      return { ok: true }
    } catch (error) {
      return errorResult('拟人化滚动', error, '拟人化滚动执行失败。')
    }
  })

  handle('actions:drag', async (event, payload) => {
    try {
      assertTrusted(event)
      const tabId = payload?.tabId || tabBrowser?.activeId
      const tab = tabBrowser?.getTab(tabId)
      if (!tab) throw new ProfileValidationError('未找到指定或激活的标签页。')
      await humanoidDrag(tab.view.webContents, payload.start, payload.end, payload.options)
      return { ok: true }
    } catch (error) {
      return errorResult('拟人化拖拽', error, '拟人化拖拽执行失败。')
    }
  })

  handle('profiles:list', async event => {
    try {
      assertTrusted(event)
      return { ok: true, profiles: profileRepository.list() }
    } catch (error) {
      return errorResult('读取配置', error, '读取浏览器配置失败。')
    }
  })

  handle('environments:list', async event => {
    try {
      assertTrusted(event)
      return { ok: true, environments: environmentRepository.list() }
    } catch (error) {
      return errorResult('读取浏览器环境', error, '读取浏览器环境失败。')
    }
  })

  handle('environments:reopen', async (event, id) => {
    try {
      assertTrusted(event)
      const result = await tabBrowser.reopen(id)
      notifyBusiness('environments:changed')
      return { ok: true, ...result, environments: environmentRepository.list(), ...tabBrowser.snapshot() }
    } catch (error) {
      return errorResult('恢复浏览器环境', error, '恢复浏览器环境失败，请检查环境目录。')
    }
  })

  handle('environments:close', async (event, id) => {
    try {
      assertTrusted(event)
      const result = await tabBrowser.closeEnvironment(id)
      notifyBusiness('environments:changed')
      return { ok: true, environments: environmentRepository.list(), ...result }
    } catch (error) {
      return errorResult('关闭浏览器环境', error, '关闭浏览器环境失败，请重试。')
    }
  })

  handle('environments:delete', async (event, id) => {
    try {
      assertTrusted(event)
      if (tabBrowser.isOpen(id)) throw new ProfileValidationError('请先关闭正在使用的浏览器环境。')
      const removal = await environmentRepository.remove(id)
      notifyBusiness('environments:changed')
      return { ok: true, deletionPending: removal.pending, environments: environmentRepository.list() }
    } catch (error) {
      return errorResult('删除浏览器环境', error, '删除浏览器环境失败，未删除原有数据。')
    }
  })

  handle('environments:update-group', async (event, payload) => {
    try {
      assertTrusted(event)
      const group = payload?.group === undefined || payload?.group === null ? '' : String(payload.group).trim()
      if (group !== DEFAULT_GROUP_NAME && !groupRepository.getByName(group)) throw new ProfileValidationError('要设置的业务分组不存在，请先创建分组。')
      const environment = await environmentRepository.updateGroup(payload?.id, group, payload?.metadataRevision)
      notifyBusiness('environments:changed')
      return { ok: true, environment, environments: environmentRepository.list() }
    } catch (error) {
      return errorResult('更新环境分组', error, '更新环境分组失败，请刷新后重试。')
    }
  })

  handle('environments:update', async (event, payload) => {
    try {
      assertTrusted(event)
      const hasGroup = Object.hasOwn(payload || {}, 'group')
      const group = payload?.group === undefined || payload?.group === null ? '' : String(payload.group).trim()
      if (hasGroup && group !== DEFAULT_GROUP_NAME && !groupRepository.getByName(group)) throw new ProfileValidationError('要设置的业务分组不存在，请先创建分组。')
      const update = {
        expectedMetadataRevision: payload?.metadataRevision,
        expectedProfileRevision: payload?.profileRevision
      }
      if (Object.hasOwn(payload || {}, 'group')) update.group = group
      for (const key of ['name', 'creationUrl', 'proxy', 'fingerprint', 'tlsFingerprint']) {
        if (Object.hasOwn(payload || {}, key)) update[key] = payload[key]
      }
      if (Object.hasOwn(update, 'fingerprint')) {
        const options = {
          tlsFingerprint: update.tlsFingerprint,
          allowCrossVersion: Boolean(update.tlsFingerprint?.emulationMode === 'cross-version')
        }
        assertFingerprintSave(update.fingerprint, fingerprintRuntime, update.proxy, options)
      }
      if (Object.hasOwn(update, 'tlsFingerprint')) assertTLSFingerprintRuntimeVersion(update.tlsFingerprint, fingerprintRuntime.chromiumVersion)
      const environment = await environmentRepository.updateProfile(payload?.id, update)
      tabBrowser.updateEnvironmentProfile(environment)
      notifyBusiness('environments:changed')
      return { ok: true, environment, environments: environmentRepository.list(), ...tabBrowser.snapshot() }
    } catch (error) {
      return errorResult('编辑浏览器环境', error, '编辑浏览器环境失败，请刷新后重试。')
    }
  })

  handle('environments:list-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'environments.list')
      let list = environmentRepository.list()
      if (req?.groupId) {
        list = list.filter(item => item.group === req.groupId)
      }
      return createResponseEnvelope(true, list, 'SUCCESS', '读取浏览器环境成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'ENV_LIST_ERROR', err.message || '读取浏览器环境失败。', null, req?.traceId)
    }
  })
  handle('environments:close-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'environments.close')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供环境标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      await tabBrowser.closeEnvironment(req.id)
      notifyBusiness('environments:changed')
      return createResponseEnvelope(true, undefined, 'SUCCESS', '关闭浏览器环境成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'ENV_CLOSE_ERROR', err.message || '关闭浏览器环境失败。', null, req?.traceId)
    }
  })
  handle('environments:remove-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'environments.remove')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供环境标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      if (tabBrowser.isOpen(req.id)) {
        const err = new Error('请先关闭正在使用的浏览器环境。')
        err.code = 'ENV_STILL_OPEN'
        throw err
      }
      const removal = await environmentRepository.remove(req.id)
      notifyBusiness('environments:changed')
      return createResponseEnvelope(true, { deletionPending: removal.pending }, 'SUCCESS', '删除浏览器环境成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'ENV_REMOVE_ERROR', err.message || '删除浏览器环境失败。', null, req?.traceId)
    }
  })
  handle('environments:update-v2', async (event, req) => {
    try {
      assertTrusted(event)
      ensureObjectRequest(req, 'environments.update')
      if (!req?.id || typeof req.id !== 'string') {
        const err = new Error('必须提供环境标识 id。')
        err.code = 'PARAM_INVALID'
        throw err
      }
      const payload = { id: req.id, ...(req.changes || {}) }
      const hasGroup = Object.hasOwn(payload || {}, 'group')
      const group = payload?.group === undefined || payload?.group === null ? '' : String(payload.group).trim()
      if (hasGroup && group !== DEFAULT_GROUP_NAME && !groupRepository.getByName(group)) {
        const err = new Error('要设置的业务分组不存在，请先创建分组。')
        err.code = 'GROUP_NOT_FOUND'
        throw err
      }
      const update = {
        expectedMetadataRevision: payload?.metadataRevision,
        expectedProfileRevision: payload?.profileRevision
      }
      if (Object.hasOwn(payload || {}, 'group')) update.group = group
      for (const key of ['name', 'creationUrl', 'proxy', 'fingerprint', 'tlsFingerprint']) {
        if (Object.hasOwn(payload || {}, key)) update[key] = payload[key]
      }
      if (Object.hasOwn(update, 'fingerprint')) {
        const options = {
          tlsFingerprint: update.tlsFingerprint,
          allowCrossVersion: Boolean(update.tlsFingerprint?.emulationMode === 'cross-version')
        }
        assertFingerprintSave(update.fingerprint, fingerprintRuntime, update.proxy, options)
      }
      if (Object.hasOwn(update, 'tlsFingerprint')) assertTLSFingerprintRuntimeVersion(update.tlsFingerprint, fingerprintRuntime.chromiumVersion)
      const environment = await environmentRepository.updateProfile(payload?.id, update)
      tabBrowser.updateEnvironmentProfile(environment)
      notifyBusiness('environments:changed')
      return createResponseEnvelope(true, environment, 'SUCCESS', '编辑浏览器环境成功', req?.traceId)
    } catch (err) {
      return createErrorEnvelope(err.code || 'ENV_UPDATE_ERROR', err.message || '编辑浏览器环境失败。', null, req?.traceId)
    }
  })

  handle('groups:list', async event => {
    try {
      assertTrusted(event)
      return { ok: true, groups: groupRepository.list() }
    } catch (error) {
      return errorResult('读取分组', error, '读取业务分组失败。')
    }
  })

  handle('groups:create', async (event, payload) => {
    try {
      assertTrusted(event)
      const group = await groupRepository.create(payload?.name)
      notifyBusiness('groups:changed')
      return { ok: true, group, groups: groupRepository.list() }
    } catch (error) {
      return errorResult('创建分组', error, '创建业务分组失败。')
    }
  })

  handle('groups:update', async (event, payload) => {
    try {
      assertTrusted(event)
      const result = await groupRepository.rename(payload?.id, payload?.name)
      await environmentRepository.renameGroup(result.previousName, result.group.name)
      notifyBusiness('groups:changed')
      notifyBusiness('environments:changed')
      return { ok: true, group: result.group, groups: groupRepository.list(), environments: environmentRepository.list() }
    } catch (error) {
      return errorResult('修改分组', error, '修改业务分组失败，请刷新后重试。')
    }
  })

  handle('groups:delete', async (event, id) => {
    try {
      assertTrusted(event)
      const group = groupRepository.get(id)
      if (!group) throw new ProfileValidationError('找不到要删除的分组。')
      await environmentRepository.renameGroup(group.name, DEFAULT_GROUP_NAME)
      await groupRepository.remove(id)
      notifyBusiness('groups:changed')
      notifyBusiness('environments:changed')
      return { ok: true, groups: groupRepository.list(), environments: environmentRepository.list() }
    } catch (error) {
      return errorResult('删除分组', error, '删除业务分组失败，请重试。')
    }
  })

  handle('profiles:draft', async (event, payload) => {
    try {
      assertTrusted(event)
      const platform = { darwin: 'MacIntel', linux: 'Linux x86_64' }[process.platform] || 'Win32'
      if (!payload?.fingerprint) throw new ProfileValidationError('请由接入应用提供指纹参数，基座不生成业务指纹。')
      const fingerprint = structuredClone(payload.fingerprint)
      const id = fingerprint.id
      // 仅新草稿默认限制非代理 UDP，不改写已保存环境的开关。
      fingerprint.modules.webrtc = true
      return {
        ok: true,
        profile: createProfileRecord({
          id,
          name: '新建配置',
          url: DEFAULT_URL,
          fingerprint
        })
      }
    } catch (error) {
      return errorResult('创建配置草稿', error, '创建配置草稿失败。')
    }
  })

  handle('profiles:preview', async (event, payload) => {
    try {
      assertTrusted(event)
      const options = {
        tlsFingerprint: payload?.tlsFingerprint,
        allowCrossVersion: Boolean(payload?.tlsFingerprint?.emulationMode === 'cross-version')
      }
      return { ok: true, ...previewFingerprintProfile(payload?.fingerprint, fingerprintRuntime, payload?.proxy, options) }
    } catch (error) {
      return errorResult('预览指纹配置', error, '无法检查指纹配置，请检查填写内容。')
    }
  })

  handle('profiles:save', async (event, payload) => {
    try {
      assertTrusted(event)
      const options = {
        tlsFingerprint: payload?.tlsFingerprint,
        allowCrossVersion: Boolean(payload?.tlsFingerprint?.emulationMode === 'cross-version')
      }
      assertFingerprintSave(payload?.fingerprint, fingerprintRuntime, payload?.proxy, options)
      if (Object.hasOwn(payload || {}, 'tlsFingerprint')) assertTLSFingerprintRuntimeVersion(payload.tlsFingerprint, fingerprintRuntime.chromiumVersion)
      const nextProfile = await profileRepository.save(payload)
      notifyBusiness('profiles:changed')
      return { ok: true, profile: clone(nextProfile), profiles: profileRepository.list() }
    } catch (error) {
      return errorResult('保存配置', error, '保存浏览器配置失败。')
    }
  })

  handle('tls:presets', async event => {
    try {
      assertTrusted(event)
      return { ok: true, presets: CHROME_TLS_VERSION_PRESETS }
    } catch (error) {
      return errorResult('获取 TLS 预设', error, '获取 TLS 预设失败。')
    }
  })

  handle('tls:resolve', async (event, payload) => {
    try {
      assertTrusted(event)
      const config = resolveTLSConfigForBrowser(payload?.target, { runtimeVersion: fingerprintRuntime.chromiumVersion })
      return { ok: true, config }
    } catch (error) {
      return errorResult('解析 TLS 策略', error, '解析 TLS 策略失败。')
    }
  })

  handle('profiles:delete', async (event, id) => {
    try {
      assertTrusted(event)
      await profileRepository.delete(id)
      notifyBusiness('profiles:changed')
      return { ok: true, profiles: profileRepository.list() }
    } catch (error) {
      return errorResult('删除配置', error, '删除浏览器配置失败。')
    }
  })

  handle('profiles:launch', async (event, payload) => {
    try {
      assertTrusted(event)
      const result = await launchProfile(payload)
      notifyBusiness('environments:changed')
      return { ok: true, ...result }
    } catch (error) {
      return errorResult('启动浏览器', error, '启动浏览器配置失败。')
    }
  })

  handle('x-grok:toggle-panel', async (event, environmentId) => {
    try {
      assertTrusted(event)
      const activeTab = tabBrowser?.getTab(tabBrowser?.activeId)
      if (!activeTab || activeTab.environmentId !== environmentId) {
        throw new ProfileValidationError('当前 X 标签已切换，请重新打开 Grok 发帖面板。')
      }
      if (!isXPlatformUrl(activeTab.view.webContents.getURL())) {
        throw new ProfileValidationError('请先切换到 X 页面，再打开 Grok 发帖面板。')
      }
      const visible = await showXGrokPanel(environmentId)
      return { ok: true, visible }
    } catch (error) {
      return errorResult('显示 X 发帖面板', error, '无法打开 Grok 发帖面板。')
    }
  })

  handle('x-grok:close-panel', async (event) => {
    try {
      assertTrusted(event)
      hideXGrokPanel()
      return { ok: true }
    } catch (error) {
      return errorResult('关闭 X 发帖面板', error, '无法关闭 Grok 发帖面板。')
    }
  })

  handle('x-grok:status', async (event, environmentId) => {
    try {
      assertTrusted(event)
      const targetId = typeof environmentId === 'object' ? environmentId?.environmentId : environmentId
      const status = xGrokAutomation?.getTaskStatus(targetId)
      return { ok: true, status }
    } catch (error) {
      return errorResult('获取X发帖状态', error, '获取状态失败。')
    }
  })

  handle('x-grok:toggle', async (event, payload) => {
    try {
      assertTrusted(event)
      const { environmentId, enabled } = payload || {}
      const status = xGrokAutomation?.toggleTask(environmentId, enabled)
      return { ok: true, status }
    } catch (error) {
      return errorResult('切换X发帖状态', error, error.message || '切换发帖状态失败。')
    }
  })

  handle('x-grok:trigger-now', async (event, environmentId) => {
    try {
      assertTrusted(event)
      const targetId = typeof environmentId === 'object' ? environmentId?.environmentId : environmentId
      const status = await xGrokAutomation?.triggerNow(targetId)
      return { ok: true, status }
    } catch (error) {
      return errorResult('触发立即发帖', error, error.message || '触发发帖失败。')
    }
  })

  handle('x-grok:update-config', async (event, payload) => {
    try {
      assertTrusted(event)
      const { environmentId, intervalMs, prompt, mentions, roamingEnabled, commentSentences, commentIntervalMs } = payload || {}
      const status = await xGrokAutomation?.updateConfig(environmentId, { intervalMs, prompt, mentions, roamingEnabled, commentSentences, commentIntervalMs })
      return { ok: true, status }
    } catch (error) {
      return errorResult('更新X发帖配置', error, error.message || '更新配置失败。')
    }
  })
}

async function createDashboard () {
  clientConfig = getClientConfig({ packaged: app.isPackaged })
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const width = Math.min(1180, Math.max(1, area.width - 80))
  const height = Math.min(800, Math.max(1, area.height - 80))
  dashboardWindow = new BrowserWindow({
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    minWidth: Math.min(980, width),
    minHeight: Math.min(680, height),
    title: clientConfig.appName,
    backgroundColor: '#f1f3f6',
    frame: false,
    icon: APPLICATION_ICON,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'browser-shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  const window = dashboardWindow
  const shellUrl = pathToFileURL(path.join(__dirname, 'browser-shell.html')).href
  capabilityRegistry.register(window.webContents, 'shell', { pinnedUrl: shellUrl })
  dashboardView = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'desktop-preload.js'), additionalArguments: bridgeArguments(), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } })
  const view = dashboardView
  const contents = view.webContents
  if (process.env.FP_AUTH_DEBUG === '1') contents.on('console-message', (_event, _level, message) => { if (typeof message === 'string' && message.startsWith('[授权诊断]')) console.log(message) })
  capabilityRegistry.register(contents, 'home', { pinnedUrl: clientConfig.appUrl })
  automationServer?.attachSession(contents.session, capabilityRegistry)
  const dashboardSession = contents.session
  if (!dashboardSession._dashboardCORSConfigured) {
    dashboardSession._dashboardCORSConfigured = true
    dashboardSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const activeId = dashboardView && !dashboardView.webContents.isDestroyed() ? dashboardView.webContents.id : -1
      if (activeId !== -1 && details.webContentsId === activeId) {
        let isDashboardOrigin = false
        try {
          if (clientConfig?.appUrl) {
            isDashboardOrigin = details.url.startsWith(new URL(clientConfig.appUrl).origin)
          }
        } catch {}
        if (!isDashboardOrigin && !details.url.startsWith('local-media:')) {
          for (const key of Object.keys(details.requestHeaders)) {
            if (/^(referer|origin)$/i.test(key)) delete details.requestHeaders[key]
          }
        }
      }
      callback({ requestHeaders: details.requestHeaders })
    })
    dashboardSession.webRequest.onHeadersReceived((details, callback) => {
      const activeId = dashboardView && !dashboardView.webContents.isDestroyed() ? dashboardView.webContents.id : -1
      if (activeId !== -1 && details.webContentsId === activeId) {
        const responseHeaders = { ...(details.responseHeaders || {}) }
        let isDashboardOrigin = false
        try {
          if (clientConfig?.appUrl) {
            isDashboardOrigin = details.url.startsWith(new URL(clientConfig.appUrl).origin)
          }
        } catch {}
        if (!isDashboardOrigin && !details.url.startsWith('local-media:')) {
          for (const key of Object.keys(responseHeaders)) {
            if (/^(access-control-allow-origin|access-control-allow-methods|access-control-allow-headers|cross-origin-resource-policy)$/i.test(key)) {
              delete responseHeaders[key]
            }
          }
          responseHeaders['access-control-allow-origin'] = ['*']
          responseHeaders['access-control-allow-methods'] = ['GET, HEAD, POST, OPTIONS']
          responseHeaders['access-control-allow-headers'] = ['*']
          responseHeaders['cross-origin-resource-policy'] = ['cross-origin']
        }
        callback({ responseHeaders })
        return
      }
      callback({ responseHeaders: details.responseHeaders })
    })
  }
  dashboardWindow.on('closed', () => {
    if (!contents.isDestroyed()) contents.close()
    if (dashboardWindow === window) { dashboardWindow = null; dashboardView = null }
  })
  tabBrowser?.attachWindow(dashboardWindow)
  tabBrowser?.attachDashboard(view, clientConfig.appUrl)
  tabBrowser.bindShortcuts(window.webContents)
  window.on('maximize', () => tabBrowser.notify())
  window.on('unmaximize', () => tabBrowser.notify())
  dashboardWindow.show()
  dashboardWindow.focus()
  dashboardWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  dashboardWindow.webContents.on('will-navigate', (event, url) => { if (url !== shellUrl) event.preventDefault() })
  await window.loadURL(shellUrl)
  try { await contents.loadURL(clientConfig.appUrl) } catch {
    tabBrowser.homeError = '固定首页无法加载，请检查服务地址或网络后刷新。'
  }
  tabBrowser.notify()
}

async function start () {
  await app.whenReady()
  try {
    protocol.handle('local-media', async request => {
      try {
        const filePath = resolveLocalMediaPath(request.url)
        if (!filePath) return new Response('Invalid media path', { status: 400 })
        const referrer = request.referrer || ''
        const allowedOrigins = [
          clientConfig?.appUrl ? new URL(clientConfig.appUrl).origin : null,
          'file:',
          'devtools:'
        ].filter(Boolean)
        if (clientConfig?.appUrl) {
          try {
            const parsedApp = new URL(clientConfig.appUrl)
            if (parsedApp.hostname === '127.0.0.1') {
              allowedOrigins.push(clientConfig.appUrl.replace('127.0.0.1', 'localhost'))
            } else if (parsedApp.hostname === 'localhost') {
              allowedOrigins.push(clientConfig.appUrl.replace('localhost', '127.0.0.1'))
            }
          } catch {}
        }
        const isAllowed = !referrer || allowedOrigins.some(origin => referrer.startsWith(origin))
        if (!isAllowed) return new Response('Forbidden', { status: 403 })
        const res = await net.fetch(pathToFileURL(filePath).toString())
        const headers = new Headers(res.headers)
        headers.set('Access-Control-Allow-Origin', '*')
        headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
        headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers
        })
      } catch {
        return new Response('File not found', { status: 404 })
      }
    })
  } catch {}
  try {
    if (!await acquireClientLock()) {
      app.quit()
      return
    }
    app.setAppUserModelId(APPLICATION_ID)
    Menu.setApplicationMenu(null)
    app.userAgentFallback = defaultUserAgent()
    await ensureUserDataPath()
    clientConfig = getClientConfig({ packaged: app.isPackaged })
    platformPackages = new PlatformPackageManager({ directory: path.join(app.getPath('userData'), 'platform-runtime'), bundledDirectory: process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'), url: clientConfig.platformManifestUrl, channel: clientConfig.environment })
    await platformPackages.initialize()
    platformRuntime = platformPackages.runtime
    void platformPackages.check().then(() => { if (platformPackages.runtime) platformRuntime = platformPackages.runtime })
    mediaPublishHost = new MediaPublishHost({ directory: path.join(app.getPath('userData'), 'media-publish'), homeUrl: clientConfig.appUrl, bundledDirectory: (!app.isPackaged && process.env.FP_MEDIA_PLATFORM_RUNTIME_DIR) || path.join(process.resourcesPath, 'media-platform-node'), manifestUrl: clientConfig.mediaPlatformManifestUrl, channel: clientConfig.environment, protection: createLocalProfileProtection(safeStorage), getHome: () => dashboardView?.webContents || null })
    try { await mediaPublishHost.initialize() } catch { console.warn('[发布执行层初始化未完成]') }
    const { recovered } = await loadProfiles()
    environmentRepository = new EnvironmentRepository(app.getPath('userData'), undefined, createLocalProfileProtection(safeStorage))
    await environmentRepository.load()
    groupRepository = new GroupRepository(app.getPath('userData'))
    await groupRepository.load(environmentRepository.list())
    extensionManager = new ExtensionManager(path.join(app.getPath('userData'), 'extensions'), target => shell.trashItem(target))
    await extensionManager.initialize()
    extensionManager.onUnload = (profileSession, id) => {
      if (extensionPopup.current?.profileSession === profileSession && extensionPopup.current.id === id) extensionPopup.close()
      for (const entry of extensionWindows) {
        if (entry.profileSession === profileSession && entry.id === id && !entry.window.isDestroyed()) entry.window.destroy()
      }
    }
    const ordinarySession = session.fromPartition('persist:ordinary-browser')
    ordinarySession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ordinarySession.setPermissionCheckHandler(() => false)
    await extensionManager.attachSession(ordinarySession)
    tabBrowser = new TabBrowser(app.getPath('userData'), environmentRepository, {
      extensionManager,
      onActiveTabChanged: () => extensionPopup.close(),
      getWindow: () => dashboardWindow,
      capabilityRegistry,
      onSessionCreated: profileSession => automationServer?.attachSession(profileSession, capabilityRegistry),
      preserveServerFingerprints: true,
      onEnvironmentChanged: () => notifyBusiness('environments:changed')
    })
    xGrokAutomation = new PlatformAutomationManager({ tabBrowser })
    xGrokAutomation.on('status-changed', task => {
      if (xGrokPanelWindow && !xGrokPanelWindow.isDestroyed() &&
          xGrokPanelEnvironmentId === task.environmentId) {
        xGrokPanelWindow.webContents.send('x-grok:status-changed', task)
      }
    })
    tabBrowser.setXGrokAutomation(xGrokAutomation)
    taskRepository = new TaskRepository(app.getPath('userData'))
    await taskRepository.load()
    taskGateway = new TaskGateway({ taskRepository })
    taskGateway.registerHandler('platform:authorize', async ({ taskId, payload, signal, sender }) => {
      platformRuntime ||= new PlatformRuntime(process.env.FP_PLATFORM_RUNTIME_DIR || path.join(process.resourcesPath, 'platform-runtime'))
      sessionObserver ||= new SessionObserver(tabBrowser)
      const desktop = { capabilities: ['session-document-v1', 'session-account-info-v1'] }
      for (const [method, operation] of Object.entries({ observeSession: 'open', readSession: 'read', readAccountSession: 'accountSession', captureSession: 'capture', closeSession: 'close' })) {
        desktop[method] = async opPayload => {
          try {
            return { ok: true, ...await sessionObserver[operation](sender, operation === 'close' ? opPayload.id : opPayload, operation === 'capture' ? desktop.authorizeCapture : null) }
          } catch (error) {
            console.error('[平台能力调用失败]', { method, code: error.code || error.name, site: error.stack?.split('\n').slice(1, 4).join(' ') })
            throw error
          }
        }
      }
      desktop.refreshIdentity = async () => {
        const policy = desktop.authorizeCapture
        const contents = tabBrowser.getTab(policy.tabId)?.view?.webContents
        if (!contents || !policy.platform.identityRequest || new URL(contents.getURL()).origin !== new URL(policy.platform.url).origin) return
        await contents.executeJavaScript('fetch(' + JSON.stringify(policy.platform.identityRequest) + ', { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) }).then(() => true).catch(() => false)')
      }
      desktop.navigate = async navPayload => {
        await tabBrowser.navigate({ ...navPayload, action: 'load' })
        return { ok: true }
      }
      const taskInput = payload?.task ? payload : { task: payload, scope: payload?.scope, resourceId: payload?.resourceId }
      if (!taskInput.task?.id) {
        taskInput.task = { ...(taskInput.task || {}), id: taskId }
      }
      const prepared = await preparePlatformAuthorization(sender, taskInput)
      const started = await platformRuntime.start(sender, { ...taskInput, ...prepared, persistAcrossNavigation: true }, desktop)

      while (!signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 800))
        if (signal.aborted) break
        const polled = await platformRuntime.poll(sender, started.id, false)
        if (polled.done) {
          if (polled.error) throw Object.assign(new Error(polled.error), { code: 'PLATFORM_AUTH_FAILED' })
          return {
            outcome: polled.result?.outcome || 'valid',
            tabId: prepared.tabId,
            environmentId: prepared.environmentId,
            accountId: taskInput.task?.accountId || null,
            result: {
              ...(polled.result || {}),
              accountId: taskInput.task?.accountId || null
            }
          }
        }
      }

      if (signal.aborted) {
        await platformRuntime.poll(sender, started.id, true)
        throw new ProfileValidationError('平台授权任务已取消。')
      }
    })
    registerIpc()
    automationServer = new AutomationServer({
      profileRepository,
      environmentRepository,
      groupRepository,
      tabBrowser,
      xGrokAutomation
    })
    try {
      await automationServer.start()
      await fs.writeFile(path.join(app.getPath('userData'), 'automation-access.json'), JSON.stringify({ url: `http://127.0.0.1:${automationServer.port}`, token: automationServer.token }), { mode: 0o600 })
    } catch (serverError) {
      console.warn('[自动化服务启动提示]', serverError?.message || serverError)
    }
    clientUpdater = new ClientUpdater({ config: clientConfig.updates, currentVersion: app.getVersion(), directory: path.join(app.getPath('userData'), 'updates'), onReady: async () => {
      if (!dashboardWindow || dashboardWindow.isDestroyed() || quitting) return
      const result = await dialog.showMessageBox(dashboardWindow, { type: 'info', title: '新版本已准备好', message: `客户端 ${clientUpdater.state.version} 已下载并通过签名和文件校验。`, buttons: ['稍后安装', '查看安装'], defaultId: 0, cancelId: 0 })
      if (result.response === 1) await installClientUpdate()
    } })
    clientUpdater.on('changed', state => { if (dashboardView && !dashboardView.webContents.isDestroyed()) dashboardView.webContents.send('updates:changed', createEventEnvelope('updates:changed', state, 'updater')) })
    await createDashboard()
    clientUpdater.start()
    if (recovered) {
      await dialog.showMessageBox(dashboardWindow, {
        type: 'warning',
        title: '配置已从备份恢复',
        message: '主配置无法读取，已加载上一份有效备份。原文件未覆盖；下次保存时会保留损坏副本。',
        buttons: ['知道了']
      })
    }
  } catch (error) {
    console.error('[启动应用]', error)
    dialog.showErrorBox('指纹浏览器启动失败', startupErrorMessage(error))
    app.quit()
    return
  }

  app.on('activate', () => { void activateClient() })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', event => {
  if (quitting || !profileRepository) return
  event.preventDefault()
  quitting = true
  clientUpdater?.stop()
  taskRepository?.destroy()
  void (async () => {
    await startup
    await extensionManager?.pending
    if (xGrokAutomation) {
      for (const platform of xGrokAutomation.platforms.values()) {
        for (const envId of [...platform.tasks.keys()]) {
          platform.onEnvironmentClosed(envId)
        }
      }
    }
    await automationServer?.stop()
    await mediaPublishHost?.dispose()
    await tabBrowser?.shutdown()
    await environmentRepository?.waitForWrites()
    await groupRepository?.waitForWrites()
    await profileRepository.waitForWrites()
    app.quit()
  })()
})

app.on('second-instance', () => { void activateClient() })
startup = start()
