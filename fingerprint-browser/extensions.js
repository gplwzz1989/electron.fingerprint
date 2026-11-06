(() => {
  const api = window.extensionManager
  const list = document.getElementById('list')
  const search = document.getElementById('search')
  const feedback = document.getElementById('feedback')
  const removal = document.getElementById('remove-dialog')
  let extensions = []
  let busy = false
  let removalId = null

  function message (text, error = false) {
    feedback.textContent = text
    feedback.hidden = !text
    feedback.classList.toggle('error-feedback', error)
  }

  function node (tag, className, text) {
    const element = document.createElement(tag)
    if (className) element.className = className
    if (text !== undefined) element.textContent = text
    return element
  }

  function button (label, action, id) {
    const element = node('button', '', label)
    element.dataset.action = action
    element.dataset.id = id
    element.disabled = busy
    return element
  }

  function render () {
    const filtered = extensions.filter(item => item.name.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase()))
    list.replaceChildren()
    document.getElementById('count').textContent = String(extensions.length)
    const empty = document.getElementById('empty')
    empty.hidden = extensions.length > 0
    if (extensions.length && !filtered.length) list.append(node('p', 'muted', '没有找到匹配的插件。'))
    for (const item of filtered) {
      const card = node('article', 'card')
      card.dataset.id = item.id
      const body = node('div', 'card-main')
      body.append(node('div', 'plugin-icon', item.name.slice(0, 1)))
      const info = node('div', 'plugin-info')
      info.append(node('h3', '', item.name), node('span', 'version', `版本 ${item.version} · 清单 V${item.manifestVersion}`), node('p', 'description', item.description || '该插件未提供描述。'))
      const status = node('div', 'status-row')
      status.append(node('span', `status ${item.error ? 'failed' : item.enabled ? 'enabled' : ''}`, item.status))
      if (item.loadedSessions) status.append(node('span', '', `${item.loadedSessions} 个会话`))
      const toggle = button(item.enabled ? '停用' : '启用', 'toggle', item.id)
      toggle.className = 'switch'
      toggle.textContent = ''
      toggle.setAttribute('role', 'switch')
      toggle.setAttribute('aria-label', `${item.enabled ? '停用' : '启用'} ${item.name}`)
      toggle.setAttribute('aria-checked', String(item.enabled))
      toggle.disabled = busy || item.pendingDelete
      status.append(toggle)
      info.append(status)
      body.append(info)
      card.append(body)
      if (item.error) card.append(node('p', 'error', item.error))
      const permissions = node('details')
      permissions.append(node('summary', '', `权限信息 · ${item.permissions.length} 项`))
      const entries = node('ul')
      for (const permission of item.permissions) entries.append(node('li', '', permission))
      if (!item.permissions.length) entries.append(node('li', '', '未声明额外权限'))
      permissions.append(entries)
      card.append(permissions)
      const actions = node('div', 'card-footer')
      if (item.hasPopup) { const open = button('打开插件', 'popup', item.id); open.disabled = busy || !item.enabled || item.pendingDelete; actions.append(open) }
      if (item.hasOptions) { const options = button('插件设置', 'options', item.id); options.disabled = busy || !item.enabled || item.pendingDelete; actions.append(options) }
      actions.append(button('删除', 'remove', item.id))
      card.append(actions)
      list.append(card)
    }
    for (const id of ['install-directory', 'install-zip', 'empty-install', 'refresh']) document.getElementById(id).disabled = busy
    list.setAttribute('aria-busy', String(busy))
  }

  async function reload () {
    const result = await api.list()
    if (!result?.ok) throw new Error(result?.error || '读取插件列表失败，请重试。')
    extensions = result.extensions
    render()
  }

  async function run (operation, success = '') {
    if (busy) return
    busy = true
    message('')
    render()
    try {
      const result = await operation()
      if (!result?.ok) throw new Error(result?.error || '插件操作未完成，请重试。')
      if (success && !result.canceled) message(success)
    } catch (error) { message(error.message || '插件操作未完成，请重试。', true) }
    finally {
      busy = false
      try { await reload() } catch (error) { message(error.message || '读取插件列表失败，请重试。', true); render() }
    }
  }

  document.getElementById('install-directory').addEventListener('click', () => run(() => api.install('directory'), '插件已安装，请查看加载状态。'))
  document.getElementById('empty-install').addEventListener('click', () => run(() => api.install('directory'), '插件已安装，请查看加载状态。'))
  document.getElementById('install-zip').addEventListener('click', () => run(() => api.install('zip'), '插件已安装，请查看加载状态。'))
  document.getElementById('refresh').addEventListener('click', () => run(() => api.list()))
  search.addEventListener('input', render)
  list.addEventListener('click', event => {
    const target = event.target.closest('button[data-action]')
    if (!target || target.disabled || busy) return
    const item = extensions.find(entry => entry.id === target.dataset.id)
    if (!item) return
    if (target.dataset.action === 'toggle') run(() => api.setEnabled(item.id, !item.enabled), '插件状态已更新，刷新网页后应用内容脚本变化。')
    if (target.dataset.action === 'popup' || target.dataset.action === 'options') run(() => api.open(item.id, target.dataset.action))
    if (target.dataset.action === 'remove') {
      removalId = item.id
      document.getElementById('remove-description').textContent = `确定删除“${item.name}”吗？该插件将从所有已打开的浏览会话中卸载。`
      removal.showModal()
    }
  })
  removal.addEventListener('close', () => {
    const id = removalId
    removalId = null
    if (removal.returnValue === 'confirm' && id) run(() => api.remove(id), '插件已删除，安装文件已移入回收站。')
    removal.returnValue = ''
  })
  api.onChanged(() => { if (!busy) void reload().catch(() => message('插件状态读取失败，请点击刷新状态。', true)) })
  void reload().catch(() => { list.setAttribute('aria-busy', 'false'); message('插件列表读取失败，请点击刷新状态重试。', true) })
})()
