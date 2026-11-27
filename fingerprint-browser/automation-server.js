const http = require('node:http')
const { URL } = require('node:url')
const {
  createProfileRecord,
  getPresetTemplates,
  getPresetTemplateById,
  normalizeUrl,
  ProfileValidationError
} = require('./profile-store')
const {
  humanoidMouseMove,
  humanoidClick,
  humanoidType,
  humanoidImeType,
  humanoidDrag,
  humanoidScroll
} = require('./humanoid-actions')
const {
  getRecommendedGPUList,
  auditGPUProfileConsistency,
  generateRandomHardwareProfile
} = require('./webgl-topology')

const DEFAULT_PORT = 39898
const DEFAULT_HOST = '127.0.0.1'
const { randomBytes, timingSafeEqual } = require('node:crypto')

class AutomationServer {
  constructor (options = {}) {
    this.resolveCloudProfile = options.resolveCloudProfile || null
    this.port = options.port !== undefined
      ? Number(options.port)
      : (Number(process.env.FP_AUTOMATION_PORT) || DEFAULT_PORT)
    this.host = options.host || process.env.FP_AUTOMATION_HOST || DEFAULT_HOST
    this.profileRepository = options.profileRepository || null
    this.environmentRepository = options.environmentRepository || null
    this.groupRepository = options.groupRepository || null
    this.tabBrowser = options.tabBrowser || null
    this.xGrokAutomation = options.xGrokAutomation || null
    this.server = null
    this.listening = false
    this.token = options.token || process.env.FP_AUTOMATION_TOKEN || randomBytes(32).toString('hex')
    if (typeof this.token !== 'string' || this.token.length < 32) throw new ProfileValidationError('本地自动化令牌至少需要三十二个字符。')
    this.authorizedSessions = new WeakSet()
  }

  async start () {
    if (this.listening) return { port: this.port, host: this.host }

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        void this.handleRequest(req, res)
      })

      this.server.on('error', error => {
        if (!this.listening) {
          reject(error)
        } else {
          console.error('[自动化服务异常]', error)
        }
      })

      this.server.listen(this.port, this.host, () => {
        this.listening = true
        const address = this.server.address()
        const actualPort = typeof address === 'object' && address ? address.port : this.port
        this.port = actualPort
        console.log(`[自动化服务] 正在监听 http://${this.host}:${this.port}`)
        resolve({ port: this.port, host: this.host })
      })
    })
  }

  async stop () {
    if (!this.server || !this.listening) return
    return new Promise(resolve => {
      this.server.close(() => {
        this.listening = false
        this.server = null
        resolve()
      })
    })
  }

  async handleRequest (req, res) {
    // 本地自动化 HTTP 只校验令牌，允许跨域访问，不将网页来源作为授权条件。
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    const supplied = Buffer.from(req.headers.authorization || '')
    const expected = Buffer.from(`Bearer ${this.token}`)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: '当前请求无权访问本地自动化接口。' }))
      return
    }

    const parsedUrl = new URL(req.url, `http://${this.host}:${this.port}`)
    const pathname = parsedUrl.pathname
    const method = req.method.toUpperCase()

    try {
      const body = await this.readJsonBody(req)
      const result = await this.route(method, pathname, parsedUrl.searchParams, body)

      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : 200
      res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(result.body ?? result))
    } catch (error) {
      const status = error.statusCode || 500
      const message = error instanceof ProfileValidationError || error?.message
        ? error.message
        : '服务器内部错误，请检查请求参数或服务状态。'
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: message }))
    }
  }

  attachSession (profileSession, registry) {
    if (this.authorizedSessions.has(profileSession)) return
    this.authorizedSessions.add(profileSession)
    // 免手动鉴权依赖真实标签身份，令牌由主进程附加；普通网页仍可自行携带有效令牌。
    profileSession.webRequest.onBeforeSendHeaders({ urls: [`http://127.0.0.1:${this.port}/api/v1/*`] }, async (details, callback) => {
      const headers = { ...details.requestHeaders }
      if (!Object.keys(headers).some(name => name.toLowerCase() === 'authorization')) {
        try {
          // 代理会话通过具名桥接访问本地接口，不把客户端令牌送入外部代理。
          if ((await profileSession.resolveProxy(details.url)).trim().toUpperCase() !== 'DIRECT') throw new Error()
          const sender = details.webContents || registry.entries.get(details.webContentsId)?.contents
          if (!details.frame) throw new Error()
          registry.assert({ sender, senderFrame: details.frame }, 'automation:request')
          headers.Authorization = `Bearer ${this.token}`
        } catch {}
      }
      callback({ requestHeaders: headers })
    })
  }

  async readJsonBody (req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return {}
    return new Promise((resolve, reject) => {
      let data = ''
      req.on('data', chunk => {
        data += chunk
        if (data.length > 2 * 1024 * 1024) {
          const err = new Error('请求体过大，不能超过 2MB。')
          err.statusCode = 413
          reject(err)
        }
      })
      req.on('end', () => {
        if (!data.trim()) return resolve({})
        try {
          resolve(JSON.parse(data))
        } catch {
          const err = new Error('请求体不是合法的 JSON 格式。')
          err.statusCode = 400
          reject(err)
        }
      })
      req.on('error', reject)
    })
  }

  async route (method, pathname, query, body) {
    // 健康检查
    if (method === 'GET' && (pathname === '/api/v1/health' || pathname === '/health')) {
      return {
        ok: true,
        status: 'running',
        version: '0.1.0',
        platform: process.platform,
        pid: process.pid,
        uptime: Math.floor(process.uptime())
      }
    }

    // 获取预设模板列表
    if (method === 'GET' && pathname === '/api/v1/presets') {
      return {
        ok: true,
        presets: getPresetTemplates()
      }
    }

    // 获取单个预设模板
    const presetMatch = pathname.match(/^\/api\/v1\/presets\/([^/]+)$/)
    if (method === 'GET' && presetMatch) {
      const preset = getPresetTemplateById(presetMatch[1])
      if (!preset) {
        const error = new Error('找不到指定的预设模板。')
        error.statusCode = 404
        throw error
      }
      return { ok: true, preset }
    }

    // 环境列表
    if (method === 'GET' && pathname === '/api/v1/environments') {
      const rawList = this.environmentRepository ? this.environmentRepository.list() : []
      const environments = rawList.map(env => ({
        ...env,
        isOpen: this.tabBrowser ? this.tabBrowser.isOpen(env.id) : false
      }))
      return { ok: true, count: environments.length, environments }
    }

    // 创建环境
    if (method === 'POST' && pathname === '/api/v1/environments/create') {
      return await this.handleCreateEnvironment(body)
    }

    // 环境快速启动
    if (method === 'POST' && pathname === '/api/v1/environments/start') {
      const id = body.id || body.environmentId
      if (!id) {
        const error = new Error('必须提供待启动环境的 id。')
        error.statusCode = 400
        throw error
      }
      return await this.handleStartEnvironment(id, body.url)
    }

    // 环境快速关闭
    if (method === 'POST' && pathname === '/api/v1/environments/stop') {
      const id = body.id || body.environmentId
      if (!id) {
        const error = new Error('必须提供待关闭环境的 id。')
        error.statusCode = 400
        throw error
      }
      return await this.handleStopEnvironment(id)
    }

    // 获取特定环境详情
    const envMatch = pathname.match(/^\/api\/v1\/environments\/([^/]+)$/)
    if (method === 'GET' && envMatch) {
      const id = envMatch[1]
      const env = this.environmentRepository?.list().find(e => e.id === id)
      if (!env) {
        const error = new Error(`未找到 ID 为 ${id} 的环境。`)
        error.statusCode = 404
        throw error
      }
      return {
        ok: true,
        environment: {
          ...env,
          isOpen: this.tabBrowser ? this.tabBrowser.isOpen(id) : false
        }
      }
    }

    // 删除特定环境
    if (method === 'DELETE' && envMatch) {
      const id = envMatch[1]
      return await this.handleDeleteEnvironment(id)
    }

    // 针对特定环境的操作: /start 或 /stop
    const envActionMatch = pathname.match(/^\/api\/v1\/environments\/([^/]+)\/(start|stop)$/)
    if (method === 'POST' && envActionMatch) {
      const id = envActionMatch[1]
      const action = envActionMatch[2]
      if (action === 'start') {
        return await this.handleStartEnvironment(id, body.url)
      } else if (action === 'stop') {
        return await this.handleStopEnvironment(id)
      }
    }

    // 标签页快照
    if (method === 'GET' && pathname === '/api/v1/tabs') {
      if (!this.tabBrowser) {
        return { ok: true, tabs: [], activeTabId: null }
      }
      return { ok: true, ...this.tabBrowser.snapshot() }
    }

    // 在指定环境中打开新标签
    if (method === 'POST' && pathname === '/api/v1/tabs/new-page') {
      if (!this.tabBrowser) {
        const error = new Error('浏览器未初始化，无法打开页面。')
        error.statusCode = 503
        throw error
      }
      const environmentId = body.environmentId || body.id
      const targetUrl = body.url ? normalizeUrl(body.url) : undefined
      const result = await this.tabBrowser.openPageTab(environmentId, targetUrl, {
        background: body.background ?? body.backgroud,
        autoclose_time: body.autoclose_time ?? body.auto_closetime
      })
      return { ok: true, ...result, ...this.tabBrowser.snapshot() }
    }

    // 导航标签页
    if (method === 'POST' && pathname === '/api/v1/tabs/navigate') {
      if (!this.tabBrowser) {
        const error = new Error('浏览器未初始化，无法导航。')
        error.statusCode = 503
        throw error
      }
      const tabId = body.tabId || body.id || this.tabBrowser.activeId
      const targetUrl = normalizeUrl(body.url)
      await this.tabBrowser.navigate({ id: tabId, action: 'load', url: targetUrl })
      return { ok: true, ...this.tabBrowser.snapshot() }
    }

    // 执行脚本调试
    if (method === 'POST' && pathname === '/api/v1/tabs/execute') {
      const tab = this.tabBrowser?.getTab(this.tabBrowser?.activeId)
      if (!tab) return { ok: false, error: 'No active tab' }
      try {
        const result = await tab.view.webContents.executeJavaScript(body.script)
        return { ok: true, result }
      } catch (err) {
        return { ok: false, error: err.message }
      }
    }

    // 拟人化行为引擎 API: 点击
    if (method === 'POST' && pathname === '/api/v1/actions/click') {
      const tabId = body.tabId || this.tabBrowser?.activeId
      const tab = this.tabBrowser?.getTab(tabId)
      if (!tab) {
        const error = new Error('未找到指定或处于激活状态的标签页。')
        error.statusCode = 404
        throw error
      }
      const target = body.selector || { x: Number(body.x), y: Number(body.y) }
      await humanoidClick(tab.view.webContents, target, body.options)
      return { ok: true, message: '拟人化点击已执行。' }
    }

    // 拟人化行为引擎 API: 打字输入
    if (method === 'POST' && pathname === '/api/v1/actions/type') {
      const tabId = body.tabId || this.tabBrowser?.activeId
      const tab = this.tabBrowser?.getTab(tabId)
      if (!tab) {
        const error = new Error('未找到指定或处于激活状态的标签页。')
        error.statusCode = 404
        throw error
      }
      if (typeof body.text !== 'string') {
        const error = new Error('必须提供待输入的文本 (text)。')
        error.statusCode = 400
        throw error
      }
      await humanoidType(tab.view.webContents, body.text, body.options)
      return { ok: true, message: '拟人化文本输入已执行。' }
    }

    // 拟人化输入法 (IME) 输入 API: 模拟拼音输入、组词 (composition) 与选词上屏
    if (method === 'POST' && pathname === '/api/v1/actions/ime-type') {
      const tabId = body.tabId || this.tabBrowser?.activeId
      const tab = this.tabBrowser?.getTab(tabId)
      if (!tab) {
        const error = new Error('未找到指定或处于激活状态的标签页。')
        error.statusCode = 404
        throw error
      }
      if (typeof body.text !== 'string') {
        const error = new Error('必须提供待输入的文本 (text)。')
        error.statusCode = 400
        throw error
      }
      await humanoidImeType(tab.view.webContents, body.text, body.options)
      return { ok: true, message: body.options?.nativeInput === true ? '原生文本输入已完成。' : '拟人化 IME 输入法组词上屏已执行。' }
    }

    // 拟人化行为引擎 API: 滚动
    if (method === 'POST' && pathname === '/api/v1/actions/scroll') {
      const tabId = body.tabId || this.tabBrowser?.activeId
      const tab = this.tabBrowser?.getTab(tabId)
      if (!tab) {
        const error = new Error('未找到指定或处于激活状态的标签页。')
        error.statusCode = 404
        throw error
      }
      await humanoidScroll(tab.view.webContents, body)
      return { ok: true, message: '拟人化惯性滚动已执行。' }
    }

    // 拟人化行为引擎 API: 拖拽/滑块
    if (method === 'POST' && pathname === '/api/v1/actions/drag') {
      const tabId = body.tabId || this.tabBrowser?.activeId
      const tab = this.tabBrowser?.getTab(tabId)
      if (!tab) {
        const error = new Error('未找到指定或处于激活状态的标签页。')
        error.statusCode = 404
        throw error
      }
      if (!body.start || !body.end) {
        const error = new Error('必须提供拖拽起点 (start) 与终点 (end)。')
        error.statusCode = 400
        throw error
      }
      await humanoidDrag(tab.view.webContents, body.start, body.end, body.options)
      return { ok: true, message: '拟人化滑块拖拽已执行。' }
    }

    // GPU 硬件拓扑推荐
    if (method === 'GET' && pathname === '/api/v1/gpu/recommend') {
      const platform = query.get('platform') || 'Win32'
      return {
        ok: true,
        platform,
        recommendations: getRecommendedGPUList(platform)
      }
    }

    // X (Twitter) Grok 自动化状态
    if (method === 'GET' && pathname === '/api/v1/x-grok/status') {
      const environmentId = query.get('environmentId') || this.tabBrowser?.getTab(this.tabBrowser?.activeId)?.environmentId
      const status = this.xGrokAutomation?.getTaskStatus(environmentId)
      return { ok: true, status }
    }

    // X (Twitter) Grok 自动化任务开关
    if (method === 'POST' && pathname === '/api/v1/x-grok/toggle') {
      const environmentId = body.environmentId || this.tabBrowser?.getTab(this.tabBrowser?.activeId)?.environmentId
      if (!environmentId) throw new Error('缺少 environmentId。')
      const status = this.xGrokAutomation?.toggleTask(environmentId, body.enabled)
      return { ok: true, status }
    }

    // X (Twitter) Grok 立即触发发帖
    if (method === 'POST' && pathname === '/api/v1/x-grok/trigger') {
      const environmentId = body.environmentId || this.tabBrowser?.getTab(this.tabBrowser?.activeId)?.environmentId
      if (!environmentId) throw new Error('缺少 environmentId。')
      const status = await this.xGrokAutomation?.triggerNow(environmentId)
      return { ok: true, status }
    }

    // X (Twitter) Grok 参数配置更新
    if (method === 'POST' && pathname === '/api/v1/x-grok/config') {
      const environmentId = body.environmentId || this.tabBrowser?.getTab(this.tabBrowser?.activeId)?.environmentId
      if (!environmentId) throw new Error('缺少 environmentId。')
      const status = await this.xGrokAutomation?.updateConfig(environmentId, {
        intervalMs: body.intervalMs,
        prompt: body.prompt,
        mentions: body.mentions,
        roamingEnabled: body.roamingEnabled,
        commentSentences: body.commentSentences,
        commentIntervalMs: body.commentIntervalMs
      })
      return { ok: true, status }
    }

    // GPU 硬件拓扑自洽性审计
    if (method === 'POST' && pathname === '/api/v1/gpu/audit') {
      const audit = auditGPUProfileConsistency(body.fingerprint || body)
      return { ok: true, audit }
    }

    // 一键生成物理自洽硬件指纹
    if (method === 'GET' && pathname === '/api/v1/fingerprint/random-hardware') {
      const platform = query.get('platform') || (process.platform === 'darwin' ? 'MacIntel' : process.platform === 'linux' ? 'Linux x86_64' : 'Win32')
      const hardware = generateRandomHardwareProfile({ platform })
      return { ok: true, platform, hardware }
    }

    // 媒体解析提取与下载测试
    if (method === 'GET' && pathname === '/api/v1/media/debug') {
      const mediaHub = this.tabBrowser?.mediaHub
      return {
        ok: true,
        tasks: mediaHub?.downloadManager ? Array.from(mediaHub.downloadManager.tasks.values()) : [],
        activeTab: mediaHub ? mediaHub.getActiveTab()?.url : null,
        extractions: mediaHub?.cachedExtractions ? Array.from(mediaHub.cachedExtractions.entries()) : [],
        sniffed: mediaHub?.sniffer ? Array.from(mediaHub.sniffer.tabRecords.entries()) : []
      }
    }

    if (method === 'POST' && pathname === '/api/v1/media/test-extract') {
      const mediaHub = this.tabBrowser?.mediaHub
      if (!mediaHub) return { ok: false, error: 'MediaHub 未挂载' }
      const res = await mediaHub.extractCurrentMedia()
      return { ok: true, extraction: res }
    }

    if (method === 'POST' && pathname === '/api/v1/media/probe') {
      const { net } = require('electron')
      const targetUrl = body.url
      const headers = body.headers || {}
      const tab = this.tabBrowser?.getTab(this.tabBrowser?.activeId)
      const tabSession = tab?.view?.webContents?.session

      const results = {}

      // Test 1: electron net.request WITH tabSession
      results.net_with_session = await new Promise(resolve => {
        try {
          const req = net.request({ url: targetUrl, session: tabSession, useSessionCookies: true })
          for (const [k, v] of Object.entries(headers)) req.setHeader(k, v)
          req.on('response', res => resolve({ status: res.statusCode, headers: res.headers }))
          req.on('error', err => resolve({ error: err.message }))
          req.end()
        } catch (e) {
          resolve({ error: e.message })
        }
      })

      // Test 2: electron net.request WITHOUT session
      results.net_without_session = await new Promise(resolve => {
        try {
          const req = net.request({ url: targetUrl })
          for (const [k, v] of Object.entries(headers)) req.setHeader(k, v)
          req.on('response', res => resolve({ status: res.statusCode, headers: res.headers }))
          req.on('error', err => resolve({ error: err.message }))
          req.end()
        } catch (e) {
          resolve({ error: e.message })
        }
      })

      // Test 3: Node native fetch
      try {
        const fetchRes = await fetch(targetUrl, { headers })
        results.node_fetch = { status: fetchRes.status, ok: fetchRes.ok }
      } catch (e) {
        results.node_fetch = { error: e.message }
      }

      // Test 4: tab playinfo inspect
      try {
        results.playinfo = await tab.view.webContents.executeJavaScript(`(() => {
          const pi = window.__playinfo__?.data?.dash;
          return {
            videoTracks: (pi?.video || []).map(v => ({ id: v.id, codecid: v.codecid, codecs: v.codecs, width: v.width, height: v.height }))
          };
        })()`)
      } catch (e) {
        results.playinfo = { error: e.message }
      }

      return { ok: true, results }
    }

    if (method === 'POST' && pathname === '/api/v1/media/download') {
      const mediaHub = this.tabBrowser?.mediaHub
      if (!mediaHub) return { ok: false, error: 'MediaHub 未挂载' }
      const tab = mediaHub.getActiveTab()
      const task = mediaHub.downloadManager.startDownload({
        tabId: tab?.id,
        session: tab?.view?.webContents?.session,
        resource: body.resource
      })
      return { ok: true, task }
    }

    // 未知路由 404
    const notFound = new Error(`未找到接口 ${method} ${pathname}`)
    notFound.statusCode = 404
    throw notFound
  }

  async handleCreateEnvironment (body) {
    const record = this.resolveCloudProfile ? await this.resolveCloudProfile(body) : createProfileRecord(body)
    if (this.groupRepository && record.group) {
      await this.groupRepository.ensure(record.group)
    }
    if (this.profileRepository) {
      await this.profileRepository.save(record)
    }

    let startResult = null
    if (body.autoStart && this.tabBrowser) {
      try {
        startResult = await this.handleStartEnvironment(record.id, record.url)
      } catch (err) {
        startResult = { error: err.message }
      }
    }

    return {
      statusCode: 201,
      body: {
        ok: true,
        message: '环境创建成功。',
        environment: record,
        started: Boolean(body.autoStart && startResult && !startResult.error),
        startResult
      }
    }
  }

  async handleStartEnvironment (id, customUrl) {
    if (!this.tabBrowser) {
      const error = new Error('浏览器环境服务未就绪。')
      error.statusCode = 503
      throw error
    }

    const isAlreadyOpen = this.tabBrowser.isOpen(id)
    if (isAlreadyOpen) {
      if (customUrl) {
        await this.tabBrowser.openPageTab(id, normalizeUrl(customUrl))
      }
      return {
        ok: true,
        message: '环境已处于运行状态。',
        environmentId: id,
        ...this.tabBrowser.snapshot()
      }
    }

    // 优先从已持久化的环境仓库中恢复
    const existingEnv = this.environmentRepository?.list().find(e => e.id === id)
    if (existingEnv) {
      const reopenResult = await this.tabBrowser.reopen(id)
      if (customUrl) {
        await this.tabBrowser.openPageTab(id, normalizeUrl(customUrl))
      }
      return {
        ok: true,
        message: '环境已恢复启动。',
        environmentId: id,
        ...reopenResult,
        ...this.tabBrowser.snapshot()
      }
    }

    // 若尚未创建环境，从 profileRepository 中启动
    const profile = this.profileRepository?.list().find(p => p.id === id)
    if (!profile) {
      const error = new Error(`未找到 ID 为 ${id} 的配置或环境。`)
      error.statusCode = 404
      throw error
    }

    if (this.groupRepository) {
      await this.groupRepository.ensure(profile.group)
    }
    const targetUrl = customUrl ? normalizeUrl(customUrl) : profile.url
    const result = await this.tabBrowser.open(profile, targetUrl)
    return {
      ok: true,
      message: '环境已成功启动。',
      environmentId: id,
      ...result,
      ...this.tabBrowser.snapshot()
    }
  }

  async handleStopEnvironment (id) {
    if (!this.tabBrowser) {
      const error = new Error('浏览器服务未就绪。')
      error.statusCode = 503
      throw error
    }

    if (!this.tabBrowser.isOpen(id)) {
      return { ok: true, message: '环境未在运行中。', environmentId: id }
    }

    const result = await this.tabBrowser.closeEnvironment(id)
    return {
      ok: true,
      message: '环境已成功关闭。',
      environmentId: id,
      ...result
    }
  }

  async handleDeleteEnvironment (id) {
    if (!this.environmentRepository) {
      const error = new Error('环境存储服务未就绪。')
      error.statusCode = 503
      throw error
    }

    if (this.tabBrowser && this.tabBrowser.isOpen(id)) {
      const error = new Error('请先关闭正在运行的环境再执行删除。')
      error.statusCode = 409
      throw error
    }

    const removal = await this.environmentRepository.remove(id)
    return {
      ok: true,
      message: '环境删除成功。',
      environmentId: id,
      deletionPending: removal?.pending ?? false
    }
  }
}

module.exports = {
  AutomationServer,
  DEFAULT_PORT,
  DEFAULT_HOST
}
