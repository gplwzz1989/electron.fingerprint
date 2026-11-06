const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { importExtension } = require('./extension-files')
const { ProfileValidationError } = require('./profile-store')

// 与现有主进程使用相同的 CommonJS 入口，直接复用发行运行时，无需增加构建依赖。
class ExtensionManager {
  constructor (directory, trashItem) {
    this.directory = path.resolve(directory)
    this.file = path.join(this.directory, 'extensions.json')
    this.trashItem = trashItem
    this.records = []
    this.sessions = new Map()
    this.pending = Promise.resolve()
    this.onUnload = () => {}
  }

  enqueue (operation) {
    const result = this.pending.then(operation)
    this.pending = result.catch(() => {})
    return result
  }

  async initialize () {
    await fs.mkdir(this.directory, { recursive: true })
    try {
      const state = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (state.format !== 1 || !Array.isArray(state.extensions)) throw new Error()
      const ids = new Set()
      for (const record of state.extensions) {
        if (!/^[a-f0-9-]{36}$/.test(record.id) || ids.has(record.id) || typeof record.enabled !== 'boolean' || typeof record.name !== 'string' || typeof record.root !== 'string' || !Array.isArray(record.permissions)) throw new Error()
        const root = path.resolve(this.directory, record.id, record.root)
        if (!root.startsWith(path.join(this.directory, record.id) + path.sep) && root !== path.join(this.directory, record.id)) throw new Error()
        ids.add(record.id)
      }
      this.records = state.extensions
    } catch (error) {
      if (error.code !== 'ENOENT') throw new ProfileValidationError('插件配置读取失败，请检查用户数据目录中的 extensions/extensions.json。')
    }
    // 删除标记先落盘，异常退出后可继续回收，避免出现已删除文件仍被自动加载的状态。
    for (const record of [...this.records]) {
      if (!record.pendingDelete) continue
      try { await this.finishRemoval(record) } catch { record.error = '删除尚未完成，请再次点击删除。' }
    }
  }

  async persist (records) {
    const temporary = path.join(this.directory, `${randomUUID()}.tmp`)
    try {
      const handle = await fs.open(temporary, 'wx', 0o600)
      try { await handle.writeFile(JSON.stringify({ format: 1, extensions: records }, null, 2) + '\n', 'utf8'); await handle.sync() } finally { await handle.close() }
      await fs.rename(temporary, this.file)
      this.records = records
    } catch (error) {
      await this.recycle(temporary).catch(() => {})
      throw error
    }
  }

  async recycle (target) {
    const resolved = path.resolve(target)
    if (!resolved.startsWith(this.directory + path.sep)) throw new ProfileValidationError('插件回收路径无效。')
    try { await fs.lstat(resolved) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    await this.trashItem(resolved)
  }

  list () {
    return this.records.map(record => {
      const loaded = [...this.sessions.values()].filter(state => state.loaded.has(record.id)).length
      const failures = [...this.sessions.values()].map(state => state.errors.get(record.id)).filter(Boolean)
      let status = loaded ? '已启用' : '等待环境启动'
      if (failures.length) status = '加载失败'
      if (!record.enabled) status = '已停用'
      if (record.pendingDelete) status = '待删除'
      return {
        id: record.id,
        name: record.name,
        description: record.description,
        version: record.version,
        manifestVersion: record.manifestVersion,
        enabled: record.enabled,
        permissions: record.permissions,
        hasPopup: record.hasPopup,
        hasOptions: record.hasOptions,
        loadedSessions: loaded,
        pendingDelete: Boolean(record.pendingDelete),
        error: record.error || failures[0] || '',
        status
      }
    })
  }

  async reconcile (profileSession, state) {
    const api = profileSession.extensions || profileSession
    for (const [id, extension] of state.loaded) {
      if (this.records.some(record => record.id === id && record.enabled && !record.pendingDelete)) continue
      api.removeExtension(extension.id)
      this.onUnload(profileSession, id)
      state.loaded.delete(id)
      state.errors.delete(id)
    }
    for (const record of this.records) {
      if (!record.enabled || record.pendingDelete) state.errors.delete(record.id)
      if (!record.enabled || record.pendingDelete || state.loaded.has(record.id)) continue
      try {
        if (typeof api.loadExtension !== 'function') throw new Error()
        const root = path.resolve(this.directory, record.id, record.root)
        const extension = await api.loadExtension(root, { allowFileAccess: false })
        state.loaded.set(record.id, extension)
        state.errors.delete(record.id)
      } catch {
        state.errors.set(record.id, '插件加载失败，请检查文件完整性及当前内核的扩展 API 兼容性。')
      }
    }
  }

  attachSession (profileSession) {
    return this.enqueue(async () => {
      let state = this.sessions.get(profileSession)
      if (!state) { state = { loaded: new Map(), errors: new Map() }; this.sessions.set(profileSession, state) }
      await this.reconcile(profileSession, state)
    })
  }

  async reconcileAll () {
    for (const [profileSession, state] of this.sessions) await this.reconcile(profileSession, state)
  }

  detachSession (profileSession) {
    return this.enqueue(async () => {
      const state = this.sessions.get(profileSession)
      if (!state) return
      const api = profileSession.extensions || profileSession
      for (const [id, extension] of state.loaded) { api.removeExtension(extension.id); this.onUnload(profileSession, id) }
      this.sessions.delete(profileSession)
    })
  }

  pageUrl (profileSession, id, type) {
    const extension = this.sessions.get(profileSession)?.loaded.get(id)
    if (!extension) throw new ProfileValidationError('插件尚未在当前环境启用，请检查加载状态。')
    const manifest = extension.manifest
    const page = type === 'options' ? manifest.options_ui?.page || manifest.options_page : manifest.action?.default_popup || manifest.browser_action?.default_popup
    if (typeof page !== 'string' || !page) throw new ProfileValidationError('该插件没有可打开的页面。')
    const url = new URL(page, extension.url)
    if (url.protocol !== 'chrome-extension:' || url.hostname !== extension.id) throw new ProfileValidationError('插件页面地址无效。')
    return url.href
  }

  install (source, confirm) {
    return this.enqueue(async () => {
      const sourcePath = await fs.realpath(source)
      const managedPath = await fs.realpath(this.directory)
      const relative = path.relative(sourcePath, managedPath)
      if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new ProfileValidationError('请选择独立的插件目录，不能导入客户端数据目录或其上级目录。')
      const id = randomUUID()
      const destination = path.join(this.directory, id)
      await fs.mkdir(destination)
      let committed = false
      try {
        const { root, manifest } = await importExtension(source, destination)
        if (this.records.some(record => manifest.key ? record.key === manifest.key : record.name === manifest.name && record.version === manifest.version)) throw new ProfileValidationError('该插件已安装，请先删除已有版本后重新安装。')
        const permissions = [...new Set([...(manifest.permissions || []), ...(manifest.host_permissions || [])])]
        if (permissions.some(value => typeof value !== 'string')) throw new ProfileValidationError('插件权限清单格式无效。')
        const record = {
          id,
          root: path.relative(destination, root),
          key: manifest.key,
          name: manifest.name,
          description: typeof manifest.description === 'string' ? manifest.description : '',
          version: manifest.version,
          manifestVersion: manifest.manifest_version,
          permissions,
          hasPopup: Boolean(manifest.action?.default_popup || manifest.browser_action?.default_popup),
          hasOptions: Boolean(manifest.options_ui?.page || manifest.options_page),
          enabled: true
        }
        if (!await confirm(record)) return { canceled: true }
        await this.persist([...this.records, record])
        committed = true
        await this.reconcileAll()
        return { canceled: false }
      } finally {
        if (!committed) await this.recycle(destination)
      }
    })
  }

  setEnabled (id, enabled) {
    return this.enqueue(async () => {
      const record = this.records.find(item => item.id === id)
      if (!record || record.pendingDelete) throw new ProfileValidationError('找不到可操作的插件。')
      if (typeof enabled !== 'boolean') throw new ProfileValidationError('插件启用状态无效。')
      await this.persist(this.records.map(item => item.id === id ? { ...item, enabled } : item))
      await this.reconcileAll()
    })
  }

  async finishRemoval (record) {
    await this.reconcileAll()
    await this.recycle(path.join(this.directory, record.id))
    await this.persist(this.records.filter(item => item.id !== record.id))
    for (const state of this.sessions.values()) state.errors.delete(record.id)
  }

  remove (id) {
    return this.enqueue(async () => {
      const record = this.records.find(item => item.id === id)
      if (!record) throw new ProfileValidationError('找不到要删除的插件。')
      const removed = { ...record, enabled: false, pendingDelete: true }
      await this.persist(this.records.map(item => item.id === id ? removed : item))
      try { await this.finishRemoval(removed) } catch { throw new ProfileValidationError('插件删除尚未完成，请关闭相关插件页面后重试。') }
    })
  }
}

module.exports = { ExtensionManager }
