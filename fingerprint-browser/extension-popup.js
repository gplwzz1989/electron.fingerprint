const path = require('node:path')
const { WebContentsView, session } = require('electron/main')
const { ProfileValidationError } = require('./profile-store')

// 插件弹出页与点击收起层均属于主窗口，插件页面继续使用所属环境的 Session。
class ExtensionPopup {
  constructor (getWindow) {
    this.getWindow = getWindow
    this.current = null
  }

  close () {
    const current = this.current
    if (!current) return
    this.current = null
    for (const [event, listener] of current.listeners) current.window.removeListener(event, listener)
    for (const view of [current.popup, current.backdrop]) {
      if (!current.window.isDestroyed() && current.window.contentView.children.includes(view)) current.window.contentView.removeChildView(view)
      if (!view.webContents.isDestroyed()) view.webContents.close()
    }
    if (!current.window.isDestroyed()) current.window.webContents.send('extensions:popup-closed')
  }

  dismiss (event) {
    if (event.sender === this.current?.backdrop.webContents && event.senderFrame === event.sender.mainFrame) this.close()
  }

  async open ({ id, profileSession, url, anchor }) {
    const previous = this.current
    this.close()
    if (previous?.id === id && previous.profileSession === profileSession) return false
    const window = this.getWindow()
    if (!window || window.isDestroyed()) throw new ProfileValidationError('浏览器窗口尚未准备好。')
    const [width, height] = window.getContentSize()
    const right = Math.min(width - 8, Math.max(8, Number.isFinite(anchor?.right) ? anchor.right : width - 80))
    const top = Math.min(height - 1, Math.max(75, Number.isFinite(anchor?.bottom) ? anchor.bottom : 75))
    const backdrop = new WebContentsView({ webPreferences: { session: session.fromPartition('extension-popup-dismiss'), preload: path.join(__dirname, 'extension-popup-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
    const popup = new WebContentsView({ webPreferences: { session: profileSession, contextIsolation: true, nodeIntegration: false, sandbox: true, enablePreferredSizeMode: true } })
    const current = { id, profileSession, window, backdrop, popup, listeners: [] }
    this.current = current
    backdrop.setBackgroundColor('#00000000')
    popup.setBackgroundColor('#ffffffff')
    backdrop.setBounds({ x: 0, y: 75, width, height: Math.max(0, height - 75) })
    const size = (preferred = { width: 420, height: 600 }) => {
      const popupWidth = Math.max(1, Math.min(Math.max(280, preferred.width), 800, width - 16))
      const popupHeight = Math.max(1, Math.min(Math.max(100, preferred.height), 600, height - top - 8))
      popup.setBounds({ x: Math.max(8, right - popupWidth), y: top, width: popupWidth, height: popupHeight })
    }
    size()
    for (const event of ['blur', 'resize', 'closed', 'minimize']) {
      const listener = () => this.close()
      current.listeners.push([event, listener])
      window.on(event, listener)
    }
    popup.webContents.on('preferred-size-changed', (_event, preferred) => { if (this.current === current) size(preferred) })
    popup.webContents.on('before-input-event', (event, input) => { if (input.key === 'Escape') { event.preventDefault(); this.close() } })
    popup.webContents.on('render-process-gone', () => { if (this.current === current) this.close() })
    for (const view of [backdrop, popup]) view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const hostname = new URL(url).hostname
    const guard = (event, destination) => {
      const next = new URL(destination)
      if (next.protocol !== 'chrome-extension:' || next.hostname !== hostname) event.preventDefault()
    }
    popup.webContents.on('will-navigate', guard)
    popup.webContents.on('will-redirect', guard)
    try {
      await backdrop.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"></head><body style="margin:0;background:transparent"></body></html>'))
      if (this.current !== current) return false
      window.contentView.addChildView(backdrop)
      window.contentView.addChildView(popup)
      await popup.webContents.loadURL(url)
      if (this.current === current) popup.webContents.focus()
      return this.current === current
    } catch {
      if (this.current !== current) return false
      this.close()
      throw new ProfileValidationError('插件弹出页加载失败，请检查插件兼容性。')
    }
  }
}

module.exports = { ExtensionPopup }
