// 开发环境真实联调：默认只检查页面；显式 --publish 才会使用现有账号正式发布。
// 输入操作复用客户端仿生 API，页面脚本仅读取状态或调用公开页面导航，不改写 DOM。
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import type { TaskSnapshot } from '../fingerprint-browser/types/media-platform-api'

interface NativeHome {
  getURL(): string
  executeJavaScript<T>(code: string): Promise<T>
  capturePage(): Promise<{ toPNG(): Buffer }>
  reloadIgnoringCache(): void
  focus(): void
  on(event: string, listener: (...values: unknown[]) => void): void
}
const { app, session, webContents, dialog } = require('electron/main') as {
  app: { whenReady(): Promise<void>; setPath(name: string, path: string): void; exit(code: number): void; commandLine: { appendSwitch(name: string, value?: string): void } }
  session: { defaultSession: { cookies: { set(value: { url: string; name: string; value: string; httpOnly: boolean }): Promise<void> } } }
  webContents: { getAllWebContents(): NativeHome[] }
  dialog: { showErrorBox(title: string, content: string): void }
}
const root = resolve(__dirname, '..'), saas = resolve(root, '../saas-server'), platform = resolve(root, '../media-platform')
const publish = process.argv.includes('--publish'), attempt = process.argv.find(value => value.startsWith('--attempt='))?.slice(10) ?? '1'
const verifyBatch = process.argv.find(value => value.startsWith('--verify-batch='))?.slice(15)
if (publish && verifyBatch) throw new Error('发布与补读验收不能同时执行。')
const directory = join(root, 'data', 'video-dev-acceptance'), report = join(directory, `video-${publish ? 'publish' : 'smoke'}-${attempt}.json`)
if (publish && existsSync(report)) throw new Error('已有发布验收记录，请先核对原批次，禁止重复提交。')
mkdirSync(directory, { recursive: true })
const origin = 'http://127.0.0.1:8088', workspaceId = '1c41cc38-82e5-4bd0-a144-bfa5cb546f96'
process.env.FP_BUILD_ENV = 'dev'
process.env.FP_APP_URL = origin + '/'
process.env.FP_BROWSER_DATA_DIR = join(directory, 'client-profile')
process.env.FP_PLATFORM_RUNTIME_DIR = join(platform, 'dist')
process.env.FP_MEDIA_PLATFORM_RUNTIME_DIR = join(platform, 'dist', 'node')
process.env.FP_PLATFORM_MANIFEST_URL = origin + '/api/platform-releases/manifest.json'
process.env.FP_MEDIA_PLATFORM_MANIFEST_URL = origin + '/api/platform-releases/node-manifest.json'
process.env.FP_AUTOMATION_PORT = '0'
app.setPath('userData', process.env.FP_BROWSER_DATA_DIR)
app.commandLine.appendSwitch('force-renderer-accessibility')

const { loadEnvironment, findDataDirectory } = require(join(saas, 'src/workspace-server')) as { loadEnvironment(root: string, environment: string): void; findDataDirectory(root?: string): string }
loadEnvironment(saas, 'dev')
interface DevDatabase {
  ready: Promise<void>
  client: { workspace: { findUnique(input: { where: { id: string } }): Promise<{ ownerId: string } | null> } }
  createSession(userId: string): Promise<{ token: string; csrf: string }>
  logout(token: string): Promise<void>
  close(): Promise<void>
}
const { WorkspaceDatabase } = require(join(saas, 'src/mysql-database')) as { WorkspaceDatabase: new (directory: string) => DevDatabase }
const input = require(join(root, 'fingerprint-browser/humanoid-actions')) as {
  humanoidClick(home: NativeHome, point: { x: number; y: number }, options?: { recheckTarget: boolean; resolvePoint: () => Promise<{ x: number; y: number }> }): Promise<void>
  humanoidNativeType(home: NativeHome, text: string, options: { selector: string; replace: boolean; baseInterval: number }): Promise<void>
  humanoidScroll(home: NativeHome, options: { x: number; y: number; deltaY: number; direction: string }): Promise<void>
}
const results: string[] = [], errors: string[] = []
let home: NativeHome | undefined, database: DevDatabase | undefined, authentication: { token: string; csrf: string } | undefined
let batchId = ''
const configFile = join(root, 'fingerprint-browser', 'client-config.json')
let createdConfiguration = false
let configurationHash = ''
let record: Record<string, unknown> = {}
const save = (extra: object = {}) => { record = { ...record, ...extra }; writeFileSync(report, JSON.stringify({ publish, results, errors, batchId, ...record }, null, 2)) }
const delay = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))
function restoreConfiguration(): void {
  if (!createdConfiguration || !existsSync(configFile)) return
  if (createHash('sha256').update(readFileSync(configFile)).digest('hex') !== configurationHash) { errors.push('验收配置已被其他操作修改，已保留原文件供核对。'); return }
  const recycle = join(directory, '回收站'); mkdirSync(recycle, { recursive: true })
  renameSync(configFile, join(recycle, 'client-config-' + Date.now() + '.json'))
  createdConfiguration = false
}

async function until<T>(operation: () => Promise<T | undefined> | T | undefined, label: string, timeoutMs = 30000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { const value = await operation(); if (value !== undefined && value !== false && value !== null) return value as T; await delay(100) }
  throw new Error(label + '等待超时。')
}
async function read<T>(expression: string): Promise<T> { if (!home) throw new Error('客户端页面尚未就绪。'); return home.executeJavaScript<T>(expression) }

async function point(expression: string): Promise<{ x: number; y: number }> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const value = await read<{ x: number; y: number; visible: boolean; scrollX: number; scrollY: number; delta: number } | null>(`(() => {
      const element = ${expression}; if (!element) return null;
      const box = element.getBoundingClientRect(); if (!box.width || !box.height) return null;
      let parent = element.parentElement; while (parent && !(parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY))) parent = parent.parentElement;
      const area = parent ? parent.getBoundingClientRect() : {top:0,bottom:innerHeight,left:0,right:innerWidth};
      const x=box.left+box.width/2,y=box.top+box.height/2,top=Math.max(0,area.top),bottom=Math.min(innerHeight,area.bottom);
      const hit=document.elementFromPoint(x,y);
      return {x:Math.round(x),y:Math.round(y),visible:y>top+2&&y<bottom-2&&x>0&&x<innerWidth&&Boolean(hit&&(hit===element||element.contains(hit))),scrollX:Math.round(Math.max(5,Math.min(innerWidth-5,(area.left+area.right)/2))),scrollY:Math.round(Math.max(5,Math.min(innerHeight-5,(top+bottom)/2))),delta:y-(top+bottom)/2};
    })()`)
    if (!value) { await delay(100); continue }
    if (value.visible) return { x: value.x, y: value.y }
    await input.humanoidScroll(home!, { x: value.scrollX, y: value.scrollY, deltaY: Math.max(100, Math.min(700, Math.abs(value.delta))), direction: value.delta < 0 ? 'up' : 'down' })
    await delay(70)
  }
  throw new Error('页面目标暂时不可见，已停止本次操作。')
}
async function clickExpression(expression: string): Promise<void> { save({ operation: expression }); const position = await point(expression); await input.humanoidClick(home!, position, { recheckTarget: true, resolvePoint: () => point(expression) }); await delay(80) }
async function click(selector: string): Promise<void> { await clickExpression('document.querySelector(' + JSON.stringify(selector) + ')') }
async function fill(selector: string, value: string): Promise<void> { await click(selector); await input.humanoidNativeType(home!, value, { selector, replace: true, baseInterval: 0 }); if (await read<string>('document.querySelector(' + JSON.stringify(selector) + ')?.value') !== value) throw new Error('页面文字输入未生效。') }
async function select(id: string, text: string): Promise<void> {
  await clickExpression(`document.getElementById(${JSON.stringify(id)})?.parentElement.querySelector('button[role="combobox"]')`)
  await clickExpression(`Array.from(document.querySelectorAll('[role="option"]')).find(element => element.textContent.trim() === ${JSON.stringify(text)})`)
}
async function api<T>(resource: string, body?: Uint8Array, extraHeaders: Record<string, string> = {}): Promise<T> {
  if (!authentication) throw new Error('开发验收会话尚未准备好。')
  const response = await fetch(origin + `/api/workspaces/${workspaceId}/` + resource, { method: body ? 'POST' : 'GET', headers: { Cookie: 'qijie_session=' + authentication.token, 'X-CSRF-Token': authentication.csrf, ...extraHeaders }, ...(body ? { body } : {}) })
  const value = await response.json() as T & { ok: boolean; message?: string }
  if (!response.ok || !value.ok) throw new Error(value.message || '开发业务接口请求未完成。')
  return value
}

async function run(): Promise<void> {
  save({ phase: '在运行时就绪前载入客户端入口' })
  if (existsSync(configFile)) throw new Error('源码目录已有客户端配置，请先核对，验收不会覆盖现有配置。')
  writeFileSync(configFile, JSON.stringify({ environment: 'dev', applicationId: 'com.qijie.fingerprintbrowser.videoacceptance', appName: '视频发布验收', appUrl: origin + '/', updatesEnabled: false, platformManifestUrl: process.env.FP_PLATFORM_MANIFEST_URL, mediaPlatformManifestUrl: process.env.FP_MEDIA_PLATFORM_MANIFEST_URL }, null, 2), { flag: 'wx' })
  createdConfiguration = true
  configurationHash = createHash('sha256').update(readFileSync(configFile)).digest('hex')
  // 与正式客户端相同，在 ready 前设置 Session 路径，避免验收入口自身改变启动顺序。
  dialog.showErrorBox = (title, content) => { throw new Error(title + '：' + content) }
  require(join(root, 'fingerprint-browser/main.js'))
  await app.whenReady()
  save({ phase: '连接开发数据库' })
  database = new WorkspaceDatabase(findDataDirectory(process.env.SAAS_DATA_DIR)); await database.ready
  save({ phase: '读取开发工作空间' })
  const workspace = await database.client.workspace.findUnique({ where: { id: workspaceId } })
  if (!workspace) throw new Error('未找到已授权测试的开发工作空间。')
  authentication = await database.createSession(workspace.ownerId)
  save({ phase: '等待真实客户端首页', acceptanceSessionHash: createHash('sha256').update(authentication.token).digest('hex') })
  home = await until(() => {
    const surfaces = webContents.getAllWebContents()
    save({ surfaces: surfaces.map(item => { try { const value = new URL(item.getURL()); return value.origin + value.pathname } catch { return '尚未导航' } }) })
    return surfaces.find(item => item.getURL().split('#')[0] === origin + '/')
  }, '客户端首页')
  save({ phase: '恢复开发业务登录态' })
  await session.defaultSession.cookies.set({ url: origin, name: 'qijie_session', value: authentication.token, httpOnly: true })
  home.reloadIgnoringCache()
  home.on('console-message', (...values) => { const message = values.find(value => typeof value === 'object' && value && 'message' in value) as { message?: string } | undefined; if (message?.message && /SyntaxError|ReferenceError|TypeError/.test(message.message)) errors.push(message.message.slice(0, 300)) })
  await until(async () => await read<boolean>('Boolean(window.WorkspaceUI && window.getMediaWorkspace?.().userId)') || undefined, '开发登录会话')
  const scope = await read<{ workspaceId: string }>('window.getMediaWorkspace()')
  if (scope.workspaceId !== workspaceId) throw new Error('页面当前工作空间与授权测试范围不同，已停止。')
  await read("window.WorkspaceUI.openPage('video-publish')")
  await until(async () => await read<boolean>('Boolean(document.querySelector("[data-pub-upload=video]"))') || undefined, '视频编辑页')
  await until(async () => await read<string>('window.MediaPublishPage.clientId') || undefined, '独立 Node 能力')
  const capability = await read<{ ok: boolean; data?: { platforms: Array<{ platformKey: string; availability: string }>; runtime: { version: string } } }>('window.workspaceBridge.mediaPublishCapabilities({contentType:"video"})')
  const expectedVersion = (JSON.parse(readFileSync(join(platform, 'dist/node/node-manifest.json'), 'utf8')) as { version: string }).version
  if (!capability.ok || capability.data?.platforms.filter(item => item.availability === 'available').length !== 6 || capability.data.runtime.version !== expectedVersion) throw new Error('客户端未加载本次六平台视频功能包，已停止。')
  results.push('真实首页与六平台视频能力已就绪，原生预加载桥接可用')
  save({ runtimeVersion: capability.data.runtime.version })
  if (verifyBatch) {
    batchId = verifyBatch
    await until(async () => await read<boolean>(`window.MediaPublishPage?.batch?.id === ${JSON.stringify(verifyBatch)}`) || undefined, '已保存的发布批次')
    await click('[data-pub-action="results"]')
    await until(async () => await read<boolean>('document.querySelectorAll("#pub-sheet-results-host .pub-task-card.state-succeeded").length === 6') || undefined, '已保存的六平台任务卡片')
    await delay(600)
    writeFileSync(join(directory, 'video-results.png'), (await home.capturePage()).toPNG())
    results.push('重新启动客户端后恢复原批次，任务看板展示六个平台受理结果，未提交新任务')
    return
  }
  await click('[data-pub-action="accounts"]')
  await until(async () => await read<boolean>('document.querySelectorAll("[data-pub-action=picker-account]:not(:disabled)").length === 6') || undefined, '平台账号选择')
  await click('[data-pub-action="picker-toggle-all"]'); await click('[data-pub-action="confirm-accounts"]')
  await fill('#pub-title', '海边片段'); await fill('#pub-text', '栖界六平台视频发布联调验证：海边片段。')
  await select('pub-visibility', '仅自己可见')
  results.push('视频编辑页可通过客户端仿生 API 选择六个平台并输入标题、描述和私密设置')
  save({ phase: '页面检查通过' })
  if (!publish) { writeFileSync(join(directory, 'video-editor.png'), (await home.capturePage()).toPNG()); return }
  const mediaDirectory = 'F:/download/栖界媒体库', names = readdirSync(mediaDirectory)
  const upload = async (prefix: string, kind: 'image' | 'video') => {
    const name = names.find(name => name.startsWith(prefix) && name.endsWith(kind === 'video' ? '.mp4' : '.jpg'))
    if (!name) throw new Error('验收素材不存在。')
    return (await api<{ asset: { id: string } }>('publish-assets', new Uint8Array(readFileSync(join(mediaDirectory, name))), { 'Content-Type': 'application/octet-stream', 'X-Media-Kind': kind, 'X-File-Name': encodeURIComponent(name) })).asset
  }
  const video = await upload('压力太大', 'video'), cover = await upload('新对话 - 豆包', 'image'), small = await upload('这条约', 'image')
  save({ assets: { video: video.id, cover: cover.id, small: small.id } })
  const choose = async (role: string, id: string) => { await click(`[data-pub-action="${role}-assets"]`); await click(`[data-pub-action="asset"][data-id="${id}"]`) }
  await choose('video', video.id); await choose('primaryCover', cover.id)
  const accounts = await api<{ items: Array<{ id: string; platform: string }> }>('accounts')
  const shipinhao = accounts.items.find(item => item.platform === 'shipinhao'), bilibili = accounts.items.find(item => item.platform === 'bilibili')
  if (!shipinhao || !bilibili) throw new Error('开发测试账号不完整。')
  await click(`[data-pub-action="account"][data-id="${shipinhao.id}"]`); await choose('primaryCover', small.id)
  await click(`[data-pub-action="account"][data-id="${bilibili.id}"]`)
  await fill('#pub-video-tags', '海边,生活记录'); await click('[data-pub-action="categories"]')
  await clickExpression("Array.from(document.querySelectorAll('[data-pub-action=category-add]')).find(element => element.textContent.trim() === '旅游出行')")
  await select('pub-option-copyright', '自制')
  const privacy = await read<Array<{ platform: string; visibility: string; ready: boolean }>>('Array.from(window.MediaPublishPage.selected).map(id => ({platform:window.MediaPublishPage.accounts.find(item=>item.id===id).platform,visibility:window.MediaPublishPage.drafts.get(id).visibility,ready:Boolean(window.MediaPublishPage.drafts.get(id).video&&window.MediaPublishPage.drafts.get(id).primaryCover)}))')
  for (const item of privacy) if (!item.ready || item.visibility !== (['shipinhao', 'bilibili'].includes(item.platform) ? 'public' : 'private')) throw new Error('发布前素材或可见范围核验未通过，已停止。')
  save({ phase: '待正式提交', privacy })
  await click('[data-pub-action="publish"]')
  await until(async () => await read<boolean>('Boolean(Array.from(document.querySelectorAll("[role=alertdialog],[role=dialog]")).find(element=>element.textContent.includes("确认发布视频")))') || undefined, '发布确认')
  await clickExpression("Array.from(document.querySelectorAll('[role=alertdialog] button,[role=dialog] button')).find(element=>element.textContent.trim()==='确认发布')")
  await until(async () => { const value = await read<string>('window.MediaPublishPage.batch?.id'); if (value) { batchId = value; save({ phase: '正式执行中', privacy }); return value } return undefined }, '发布业务批次')
  const deadline = Date.now() + 20 * 60 * 1000
  let last = ''
  while (Date.now() < deadline) {
    const batch = await read<{ id: string; rejected: Array<{ message: string }>; tasks: Array<{ platformKey: string; attempt: { state: string; savedSequence: number; snapshot?: TaskSnapshot } }> }>('window.MediaPublishPage.batch')
    const states = batch.tasks.map(task => ({ platform: task.platformKey, state: task.attempt.state, sequence: task.attempt.snapshot?.sequence, savedSequence: task.attempt.savedSequence }))
    const summary = JSON.stringify(states)
    if (summary !== last) { console.log(JSON.stringify({ states })); save({ phase: '正式执行中', privacy, states }); last = summary }
    if (batch.rejected.length) throw new Error('部分账号未能创建执行任务，请核对开发批次。')
    if (batch.tasks.length === 6 && batch.tasks.every(task => ['succeeded', 'failed', 'unknown', 'cancelled', 'admission-rejected'].includes(task.attempt.state) && (task.attempt.snapshot?.sequence ?? 0) === task.attempt.savedSequence)) {
      save({ phase: '执行完成', privacy, tasks: batch.tasks })
      if (batch.tasks.some(task => task.attempt.snapshot?.receipt?.submission !== 'accepted')) throw new Error('部分平台未取得正式受理，请核对已保存的原任务，禁止整体重发。')
      results.push('六平台经真实页面、业务组装、JSAPI、单文件 Node 包和事件保存取得受理')
      home.reloadIgnoringCache()
      await until(async () => { try { return await read<boolean>(`window.MediaPublishPage?.batch?.id === ${JSON.stringify(batchId)} && window.MediaPublishPage.batch.tasks.every(task=>task.attempt.snapshot?.receipt?.submission==='accepted')`) || undefined } catch { return undefined } }, '刷新后恢复批次')
      results.push('页面刷新后恢复同一批次的六个平台受理记录')
      writeFileSync(join(directory, 'video-results.png'), (await home.capturePage()).toPNG())
      save({ ok: true, phase: '完整链路通过', privacy, tasks: batch.tasks })
      return
    }
    await delay(1000)
  }
  throw new Error('发布联调等待超时，请核对原批次和客户端检查点。')
}

const deadline = setTimeout(() => { errors.push('验收执行达到总时限，请核对最后阶段和原批次。'); restoreConfiguration(); save({ ok: false, phase: '验收等待超时' }); app.exit(2) }, publish ? 25 * 60 * 1000 : 90 * 1000)
void run().then(() => { save({ ok: true, phase: publish ? '完整链路通过' : '页面检查通过' }) }).catch(async error => {
  const message = error instanceof Error ? error.message : '开发视频联调未完成。'
  errors.push(message); save({ ok: false, phase: '验收未完成' }); console.error('视频联调未完成：' + message); process.exitCode = 1
  if (home) try { writeFileSync(join(directory, `video-failure-${attempt}.png`), (await home.capturePage()).toPNG()) } catch {}
}).finally(async () => {
  clearTimeout(deadline)
  if (database && authentication) await database.logout(authentication.token).catch(() => {})
  await database?.close().catch(() => {})
  try { restoreConfiguration() } catch { errors.push('验收配置未能自动移入回收目录，请在下次启动前核对。'); save({ ok: false }) }
  app.exit(process.exitCode || 0)
})
