const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { ProfileValidationError } = require('./profile-store')

function validateSessionSnapshot (snapshot) {
  const fail = () => { throw new ProfileValidationError('云端会话格式或来源无效，恢复已阻止。') }
  if (!snapshot || snapshot.format !== 'desktop-session-v1' || Buffer.byteLength(JSON.stringify(snapshot)) > 262144 || !Array.isArray(snapshot.origins) || !snapshot.origins.length || snapshot.origins.length > 8 || !Array.isArray(snapshot.cookies) || snapshot.cookies.length > 1000) fail()
  const origins = snapshot.origins.map(value => { try { const url = new URL(value); if (url.protocol !== 'https:' || url.origin !== value) fail(); return url.origin } catch { return fail() } })
  if (snapshot.version !== undefined && !(typeof snapshot.version === 'string' && snapshot.version.length > 0 && snapshot.version.length <= 160 || Number.isSafeInteger(snapshot.version) && snapshot.version > 0)) fail()
  const cookies = []
  for (const cookie of snapshot.cookies) {
    if (!cookie || typeof cookie.name !== 'string') fail()
    // 忽略空名称的无效匿名 Cookie，不中断整包恢复
    if (!cookie.name.trim()) continue
    if (/[\x00-\x20\x7f=;,]/.test(cookie.name) || typeof cookie.value !== 'string' || /[\r\n\x00]/.test(cookie.value) || typeof cookie.domain !== 'string') fail()
    // 当前 Electron Cookie 写接口未声明分区键，不能将分区 Cookie 静默降级为普通 Cookie。
    if (cookie.partitionKey !== undefined && cookie.partitionKey !== null) fail()
    const domainCookie = cookie.domain.startsWith('.')
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(domain) || !domain.includes('.') && domain !== 'localhost' || cookie.path !== undefined && (typeof cookie.path !== 'string' || !cookie.path.startsWith('/')) || cookie.expirationDate !== undefined && !Number.isFinite(cookie.expirationDate)) fail()
    if (cookie.sameSite !== undefined && !['unspecified', 'no_restriction', 'lax', 'strict'].includes(cookie.sameSite)) fail()
    for (const key of ['secure', 'httpOnly', 'hostOnly']) if (cookie[key] !== undefined && typeof cookie[key] !== 'boolean') fail()
    const path = cookie.path || '/'
    // 兼容旧版采集将安全属性置为 false 的快照；只补足 Chromium 强制要求的属性，不扩大域或路径。
    const secure = cookie.secure === true || cookie.sameSite === 'no_restriction' || /^__(Secure|Host|Http)-/.test(cookie.name)
    const httpOnly = cookie.httpOnly === true || /^__(Http|Host-Http)-/.test(cookie.name)
    const result = { url: `https://${domain}${path}`, name: cookie.name, value: cookie.value, path, secure, httpOnly }
    // 与 desktop 保持一致：以前导点区分 Domain Cookie；无点时省略 domain 字段。
    if (domainCookie) result.domain = cookie.domain
    if (cookie.expirationDate !== undefined) result.expirationDate = cookie.expirationDate
    if (cookie.sameSite !== undefined) result.sameSite = cookie.sameSite
    cookies.push(result)
  }
  const storage = snapshot.storage || {}
  if (typeof storage !== 'object' || Array.isArray(storage) || Object.keys(storage).some(origin => !origins.includes(origin))) fail()
  for (const entries of Object.values(storage)) if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.entries(entries).some(([key, value]) => key.length > 512 || typeof value !== 'string')) fail()
  return { format: snapshot.format, origins, cookies, storage, version: snapshot.version }
}

// 每次打开目标会话均恢复保存的凭据；平台规则与账号含义由密文生产方决定。
async function restoreSessionSnapshot (contents, snapshot, { dataDir } = {}) {
  const markerFile = dataDir && snapshot.version !== undefined ? path.join(dataDir, 'session-restore-version.json') : null
  // 复用标签先停止旧页面，避免平台脚本在恢复过程中改写登录信息。
  if (/^https?:/.test(contents.getURL())) {
    contents.stop()
    await contents.loadURL('about:blank')
  }
  // 本机版本较新也不能据此保留旧登录状态；每次打开均以本次取得的服务端快照覆盖。
  let cookieComplete = true
  let persistPromise
  const persist = () => {
    // 加载事件与打开账号流程可能同时校验；同一版本只写一次，避免 Windows 并发替换文件失败。
    if (!persistPromise) persistPromise = persistVersion()
    return persistPromise
  }
  const persistVersion = async () => {
    if (!markerFile) return
    const temporary = markerFile + '.' + randomUUID() + '.tmp'
    await fs.writeFile(temporary, JSON.stringify({ version: snapshot.version, complete: cookieComplete }), { encoding: 'utf8', mode: 0o600 })
    await fs.rename(temporary, markerFile)
  }
  const logCookieFailure = (message, error, index) => {
    // 只记录位置与内核拒绝代码，不输出 Cookie 值或原始错误对象。
    const reasons = String(error?.message || '').match(/\bEXCLUDE_[A-Z_]+\b/g) || []
    try { console.warn(message, { index, reasons: [...new Set(reasons)] }) } catch { /* 保留失败事实，不输出任何 Cookie 值。 */ }
  }
  // 每条 Cookie 必须实际写入；HttpOnly 覆盖冲突通过宿主调试通道精确重写，不清空其他 Cookie。
  for (const [index, cookie] of snapshot.cookies.entries()) {
    try {
      try { await contents.session.cookies.set(cookie) } catch (error) {
        if (!/EXCLUDE_OVERWRITE_HTTP_ONLY/.test(String(error?.message || ''))) throw error
        if (!contents.getURL()) await contents.loadURL('about:blank')
        const attached = !contents.debugger.isAttached()
        try {
          if (attached) contents.debugger.attach('1.3')
          // 调试协议会将 HTTPS 写入来源自动标为 Secure；非安全 Cookie 使用 HTTP 来源保持属性。
          const parameters = { ...cookie, url: cookie.secure ? cookie.url : cookie.url.replace(/^https:/, 'http:') }
          delete parameters.expirationDate
          if (cookie.expirationDate !== undefined) parameters.expires = cookie.expirationDate
          if (cookie.sameSite === 'unspecified') delete parameters.sameSite
          else if (cookie.sameSite) parameters.sameSite = { no_restriction: 'None', lax: 'Lax', strict: 'Strict' }[cookie.sameSite]
          const result = await contents.debugger.sendCommand('Network.setCookie', parameters)
          if (result.success !== true) throw new Error('Cookie 写入未成功')
        } finally {
          if (attached && !contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach()
        }
      }
    } catch (error) {
      cookieComplete = false
      logCookieFailure('[会话恢复] Cookie 写入失败，继续恢复其他条目并打开账号。', error, index)
    }
  }
  try {
    const saved = await contents.session.cookies.get({})
    for (const cookie of snapshot.cookies) {
      const domain = cookie.domain || new URL(cookie.url).hostname
      const actual = saved.find(item => item.name === cookie.name && item.domain === domain && item.path === cookie.path)
      if (!actual || actual.value !== cookie.value || actual.secure !== cookie.secure || actual.httpOnly !== cookie.httpOnly ||
          cookie.sameSite !== undefined && actual.sameSite !== cookie.sameSite ||
          cookie.expirationDate !== undefined && Math.abs((actual.expirationDate ?? 0) - cookie.expirationDate) > 1) {
        console.warn('[会话恢复] Cookie 读回不一致。', { index: snapshot.cookies.indexOf(cookie), missing: !actual, valueMatches: actual?.value === cookie.value, secure: actual?.secure, httpOnly: actual?.httpOnly, sameSite: actual?.sameSite, expirationMatches: Math.abs((actual?.expirationDate ?? 0) - (cookie.expirationDate ?? 0)) <= 1 })
        cookieComplete = false
      }
    }
    await contents.session.cookies.flushStore()
  } catch (error) {
    cookieComplete = false
    logCookieFailure('[会话恢复] Cookie 校验或持久化未完成，继续打开账号。', error)
  }
  const warning = cookieComplete ? '' : '部分登录信息未能恢复，账号页面已打开，请刷新或重新授权。'
  if (!cookieComplete) await persist().catch(() => {})
  const pending = new Set(Object.keys(snapshot.storage || {}))
  if (!pending.size) return { verify: persist, cleanup: async () => {}, warning }
  // 新建 WebContents 尚无渲染目标时先初始化空白文档，不向平台发送未恢复的请求。
  if (!contents.getURL()) await contents.loadURL('about:blank')
  const marker = '__desktop_restore_' + randomUUID().replaceAll('-', '')
  const attached = !contents.debugger.isAttached(); let identifier; let stopped = false
  if (attached) {
    try { contents.debugger.attach('1.3') } catch {}
  }
  const cleanup = async () => {
    if (stopped) return; stopped = true
    contents.removeListener('did-frame-finish-load', onLoad)
    try { if (identifier && !contents.isDestroyed()) await contents.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier }) } catch {}
    if (attached && !contents.isDestroyed() && contents.debugger.isAttached()) {
      try { contents.debugger.detach() } catch {}
    }
  }
  const verify = async () => {
    if (contents.isDestroyed()) return
    try {
      for (const frame of contents.mainFrame?.framesInSubtree || []) {
        let origin; try { origin = new URL(frame.url).origin } catch { continue }
        if (!pending.has(origin)) continue
        const restored = await frame.executeJavaScript(`localStorage.getItem(${JSON.stringify(marker)}) === 'done'`).catch(() => false)
        if (restored) pending.delete(origin)
      }
      if (!pending.size) {
        try { contents.session.flushStorageData() } catch {}
        await persist()
        await cleanup()
      }
    } catch (err) {
      console.warn('[会话恢复] 校验跳过:', err.message)
    }
  }
  const onLoad = () => { void verify().catch(() => {}) }
  contents.on('did-frame-finish-load', onLoad); contents.once('destroyed', () => { void cleanup() })
  try {
    await contents.debugger.sendCommand('Page.enable')
    const source = `(() => { const data=${JSON.stringify(snapshot.storage)}; const values=data[location.origin]; if(!values || localStorage.getItem(${JSON.stringify(marker)})==='done')return; for(const [key,value] of Object.entries(values))localStorage.setItem(key,value); localStorage.setItem(${JSON.stringify(marker)},'done'); })()`
    identifier = (await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source, worldName: 'desktop-session-restore' })).identifier
    return { verify, cleanup, warning }
  } catch (err) {
    await cleanup()
    console.warn('[会话恢复] 无法准备页面存储恢复，已跳过存储恢复保持页面可用:', err.message)
    return { verify: async () => {}, cleanup: async () => {}, warning: warning || '部分登录信息未能恢复，账号页面已打开，请刷新或重新授权。' }
  }
}
module.exports = { validateSessionSnapshot, restoreSessionSnapshot }
