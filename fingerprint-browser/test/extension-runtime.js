// 使用现有运行时与真实主进程、页面、扩展执行链验证；仅文件选择和安装确认使用测试输入。
const { app, BrowserWindow, Menu, dialog, webContents, session, shell } = require('electron/main')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const assert = require('node:assert/strict')
const { ExtensionManager } = require('../extension-manager')
const report = process.argv[2]
const results = []
let directory
let server
let menu
const originalBuild = Menu.buildFromTemplate
Menu.buildFromTemplate = function (template) { menu = originalBuild.call(this, template); return menu }
const waitFor = async predicate => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await predicate()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('等待运行时结果超时。')
}
const timer = setTimeout(() => { void fs.writeFile(report, JSON.stringify({ ok: false, results, error: '验收超时' })).finally(() => app.exit(1)) }, 90000)

async function run () {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qijie-extension-runtime-'))
  process.env.FP_BROWSER_DATA_DIR = directory
  process.env.FP_BUILD_ENV = 'dev'
  server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end('<!doctype html><html lang="zh-CN"><title>插件验收网页</title><body>插件执行测试</body></html>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/`
  process.env.FP_APP_URL = url
  process.env.FP_PLATFORM_MANIFEST_URL = url + 'manifest.json'
  process.env.FP_MEDIA_PLATFORM_MANIFEST_URL = url + 'node-manifest.json'
  const source = path.join(directory, 'test-plugin')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: '真实运行时验收插件', version: '1.0', permissions: ['storage'], host_permissions: [url + '*'], content_scripts: [{ matches: [url + '*'], js: ['content.js'] }], action: { default_popup: 'popup.html' }, options_page: 'popup.html' }))
  await fs.writeFile(path.join(source, 'content.js'), 'document.documentElement.dataset.extensionTest = "已执行";')
  await fs.writeFile(path.join(source, 'popup.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><h1>真实插件页面</h1><script src="popup.js"></script></body></html>')
  await fs.writeFile(path.join(source, 'popup.js'), 'chrome.storage.local.get("environment", result => {document.body.dataset.saved = result.environment || "";});')
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
  dialog.showMessageBox = async (_window, options) => {
    if (options.title === '安装插件') assert.match(options.detail, /storage/)
    return { response: 1 }
  }
  dialog.showErrorBox = (_title, message) => { throw new Error(message) }
  const config = require('../client-config')
  const getClientConfig = config.getClientConfig
  config.getClientConfig = options => ({ ...getClientConfig(options), applicationId: `com.qijie.extensiontest.run${process.pid}`, appName: '插件功能验收' })
  require('../main')
  const host = await waitFor(() => webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/browser-shell.html')))
  await waitFor(async () => host.executeJavaScript('Boolean(window.browserShell)'))
  await host.executeJavaScript('window.browserShell.windowAction("menu")')
  const item = menu.items.find(entry => entry.label === '插件管理')
  assert(item)
  menu.closePopup()
  item.click()
  const management = await waitFor(() => webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/extensions.html')))
  await waitFor(async () => management.executeJavaScript('Boolean(window.extensionManager)'))
  assert.equal((await management.executeJavaScript('window.extensionManager.list()')).ok, true)
  await waitFor(() => host.executeJavaScript('document.getElementById("address").value === "qijie:extention-manage"'))
  assert.deepEqual(await host.executeJavaScript('({title:document.getElementById("address").title,readOnly:document.getElementById("address").readOnly})'), { title: 'qijie:extention-manage', readOnly: true })
  results.push('插件管理地址栏及悬浮提示显示自定义别名，地址只读且本地页面权限有效')
  results.push('真实右上角菜单打开插件管理页，受限桥接可用')
  assert.equal((await management.executeJavaScript('window.extensionManager.install("directory")')).ok, true)
  const id = (await management.executeJavaScript('window.extensionManager.list()')).extensions[0].id
  await waitFor(() => management.executeJavaScript('document.querySelectorAll(".card").length === 1'))
  await waitFor(() => host.executeJavaScript('document.querySelectorAll(".extension-button").length === 1'))
  const windowCount = BrowserWindow.getAllWindows().length
  const openPopup = async () => {
    await host.executeJavaScript('document.querySelector(".extension-button").click()')
    return await waitFor(() => webContents.getAllWebContents().find(contents => contents.getURL().startsWith('chrome-extension:')))
  }
  let popup = await openPopup()
  assert.equal(BrowserWindow.getAllWindows().length, windowCount)
  const parent = BrowserWindow.fromWebContents(host)
  const view = parent.contentView.children.find(item => item.webContents === popup)
  assert(view)
  assert(view.getBounds().y >= 75)
  assert(view.getBounds().x + view.getBounds().width <= parent.getContentSize()[0])
  assert.equal(await popup.executeJavaScript('document.querySelector("h1").textContent'), '真实插件页面')
  await popup.executeJavaScript('chrome.storage.local.set({environment:"普通环境"})')
  const backdrop = webContents.getAllWebContents().find(contents => contents.getURL().startsWith('data:text/html;charset=utf-8,'))
  await backdrop.executeJavaScript('document.dispatchEvent(new PointerEvent("pointerdown", {bubbles:true}))')
  await waitFor(() => popup.isDestroyed())
  popup = await openPopup()
  popup.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await waitFor(() => popup.isDestroyed())
  assert.equal((await management.executeJavaScript(`window.extensionManager.open(${JSON.stringify(id)}, "popup")`)).ok, true)
  popup = await waitFor(() => webContents.getAllWebContents().find(contents => contents.getURL().startsWith('chrome-extension:')))
  assert.equal(BrowserWindow.getAllWindows().length, windowCount)
  const anchorRight = await host.executeJavaScript('document.querySelector(".extension-button").getBoundingClientRect().right')
  const popupBounds = parent.contentView.children.find(item => item.webContents === popup).getBounds()
  assert(Math.abs(popupBounds.x + popupBounds.width - anchorRight) <= 1)
  await host.executeJavaScript('document.querySelector(".extension-button").click()')
  await waitFor(() => popup.isDestroyed())
  popup = await openPopup()
  results.push('右上角插件按钮打开主窗口内浮层，无独立窗口；点击外部及 Escape 自动收起，扩展存储可用')
  await host.executeJavaScript('window.browserShell.create()')
  await waitFor(() => popup.isDestroyed())
  const tabs = await host.executeJavaScript('window.browserShell.state()')
  const tab = tabs.tabs.find(entry => entry.kind === 'ordinary')
  await host.executeJavaScript(`window.browserShell.navigate({id:${JSON.stringify(tab.id)},action:"load",url:${JSON.stringify(url)}})`)
  await waitFor(() => host.executeJavaScript(`document.getElementById("address").value === ${JSON.stringify(url)}`))
  assert.equal(await host.executeJavaScript('document.getElementById("address").readOnly'), false)
  const ordinary = webContents.getAllWebContents().find(contents => contents.getURL() === url && contents.session === session.fromPartition('persist:ordinary-browser'))
  assert(ordinary)
  await waitFor(() => ordinary.executeJavaScript('document.documentElement.dataset.extensionTest === "已执行"'))
  assert.deepEqual(await ordinary.executeJavaScript('[typeof window.extensionManager,typeof window.desktopBridge,typeof require]'), ['undefined', 'undefined', 'undefined'])
  const home = webContents.getAllWebContents().find(contents => contents.getURL() === url && contents !== ordinary)
  assert.equal(await home.executeJavaScript('document.documentElement.dataset.extensionTest'), undefined)
  results.push('普通标签真实执行内容脚本，固定首页未加载插件，第三方网页没有管理桥接')
  const second = session.fromPath(path.join(directory, 'isolated-environment'))
  if (second.setFingerprintConfig) second.setFingerprintConfig({ ...require('../profile-store').getDefaultProfile(), enabled: false })
  const restored = new ExtensionManager(path.join(directory, 'extensions'), target => shell.trashItem(target))
  await restored.initialize()
  await restored.attachSession(second)
  const separate = new BrowserWindow({ show: false, webPreferences: { session: second, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  await separate.loadURL(restored.pageUrl(second, id, 'popup'))
  await waitFor(() => separate.webContents.executeJavaScript('document.body.dataset.saved !== undefined'))
  assert.equal(await separate.webContents.executeJavaScript('document.body.dataset.saved'), '')
  separate.destroy()
  await restored.detachSession(second)
  results.push('读取持久化清单后恢复加载，扩展存储在独立环境间隔离')
  popup = await openPopup()
  await management.executeJavaScript(`window.extensionManager.setEnabled(${JSON.stringify(id)},false)`)
  assert(popup.isDestroyed())
  ordinary.reload()
  await waitFor(() => !ordinary.isLoading())
  assert.equal(await ordinary.executeJavaScript('document.documentElement.dataset.extensionTest'), undefined)
  await management.executeJavaScript(`window.extensionManager.setEnabled(${JSON.stringify(id)},true)`)
  ordinary.reload()
  await waitFor(() => ordinary.executeJavaScript('document.documentElement.dataset.extensionTest === "已执行"'))
  results.push('停用关闭插件弹窗，刷新后内容脚本停止；启用后恢复执行')
  const managementTab = (await host.executeJavaScript('window.browserShell.state()')).tabs.find(entry => entry.kind === 'extensions')
  await host.executeJavaScript(`window.browserShell.select(${JSON.stringify(managementTab.id)})`)
  await waitFor(() => host.executeJavaScript('document.getElementById("address").value === "qijie:extention-manage"'))
  await management.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const screenshot = report + '.png'
  const image = await management.capturePage()
  await fs.writeFile(screenshot, image.toPNG())
  await management.executeJavaScript(`window.extensionManager.remove(${JSON.stringify(id)})`)
  assert.equal((await management.executeJavaScript('window.extensionManager.list()')).extensions.length, 0)
  await assert.rejects(fs.access(path.join(directory, 'extensions', id)))
  await fs.access(path.join(source, 'manifest.json'))
  results.push('真实删除卸载扩展并回收安装副本，原始导入目录保留')
  await fs.writeFile(report, JSON.stringify({ ok: true, runtime: process.versions, screenshot, results }, null, 2))
}

run().catch(async error => {
  await fs.writeFile(report, JSON.stringify({ ok: false, error: error.message, stack: error.stack, results }, null, 2))
  process.exitCode = 1
}).finally(() => { clearTimeout(timer); server?.close(); app.exit(process.exitCode || 0) })
