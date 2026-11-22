// AI 生图嗅探与 SaaS 同步助手 - Popup 控制逻辑
document.addEventListener('DOMContentLoaded', async () => {
  const imageGrid = document.getElementById('image-grid')
  const emptyState = document.getElementById('empty-state')
  const selectAllCheckbox = document.getElementById('select-all-checkbox')
  const totalCountSpan = document.getElementById('total-count')
  const selectedCountSpan = document.getElementById('selected-count')
  const visibleCountSpan = document.getElementById('visible-count')
  const platformBadge = document.getElementById('platform-badge')
  const promptSearch = document.getElementById('prompt-search')
  const btnBatchDownload = document.getElementById('btn-batch-download')
  const btnSyncSaas = document.getElementById('btn-sync-saas')
  const btnCopyPrompts = document.getElementById('btn-copy-prompts')
  const syncProgressBar = document.getElementById('sync-progress-bar')
  const progressFill = document.getElementById('progress-fill')
  const progressStatus = document.getElementById('progress-status')
  const saasFolderSelect = document.getElementById('saas-folder-select')
  const autoTagCheck = document.getElementById('auto-tag-check')

  let allImages = []
  let selectedIds = new Set()
  let currentPlatform = null

  // 获取当前活跃 Tab 的捕获数据
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (tab && tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'GET_CAPTURED_IMAGES' }, (res) => {
        if (chrome.runtime.lastError || !res) return
        currentPlatform = res.platform
        platformBadge.textContent = currentPlatform?.name || '通用 AI 页面'
        if (Array.isArray(res.items)) {
          allImages = res.items
          renderGrid()
        }
      })
    }
  } catch (_) {}

  function getFilteredImages() {
    const keyword = promptSearch.value.trim().toLowerCase()
    return allImages.filter(img => {
      if (!keyword) return true
      return (img.prompt || '').toLowerCase().includes(keyword)
    })
  }

  function renderGrid() {
    const filtered = getFilteredImages()
    totalCountSpan.textContent = allImages.length
    visibleCountSpan.textContent = filtered.length

    if (filtered.length === 0) {
      emptyState.style.display = 'flex'
      imageGrid.querySelectorAll('.image-card').forEach(el => el.remove())
      updateSelectionCounts()
      return
    }

    emptyState.style.display = 'none'
    imageGrid.querySelectorAll('.image-card').forEach(el => el.remove())

    filtered.forEach(img => {
      const isSelected = selectedIds.has(img.id)
      const card = document.createElement('div')
      card.className = 'image-card'
      card.innerHTML = `
        <div class="image-thumb-wrapper">
          <input type="checkbox" class="card-select-checkbox" data-id="${img.id}" ${isSelected ? 'checked' : ''}>
          <span class="card-platform-tag">${img.platformName || 'AI'}</span>
          <img src="${img.thumbnailUrl || img.url}" alt="${img.prompt || ''}" loading="lazy">
          <span class="card-dimension-tag">${img.width || 1024}×${img.height || 1024}</span>
        </div>
        <div class="card-meta">
          <div class="card-prompt" title="${img.prompt || ''}">${img.prompt || '无提示词'}</div>
          <div class="card-actions">
            <button class="btn-mini-icon btn-copy-one" data-prompt="${img.prompt || ''}">📋 复制词</button>
            <button class="btn-mini-icon btn-download-one" data-id="${img.id}">⬇️ 下载</button>
          </div>
        </div>
      `

      // 绑定单选与操作
      const checkbox = card.querySelector('.card-select-checkbox')
      checkbox.addEventListener('change', (e) => {
        if (e.target.checked) selectedIds.add(img.id)
        else selectedIds.delete(img.id)
        updateSelectionCounts()
      })

      card.querySelector('.btn-copy-one').addEventListener('click', (e) => {
        const text = e.target.getAttribute('data-prompt')
        navigator.clipboard.writeText(text)
        e.target.textContent = '✅ 已复制'
        setTimeout(() => { e.target.textContent = '📋 复制词' }, 1500)
      })

      card.querySelector('.btn-download-one').addEventListener('click', () => {
        chrome.runtime.sendMessage({
          type: 'DOWNLOAD_IMAGES',
          items: [img]
        })
      })

      imageGrid.appendChild(card)
    })

    updateSelectionCounts()
  }

  function updateSelectionCounts() {
    const filtered = getFilteredImages()
    selectedCountSpan.textContent = selectedIds.size
    selectAllCheckbox.checked = filtered.length > 0 && filtered.every(img => selectedIds.has(img.id))
  }

  // 全选/反选
  selectAllCheckbox.addEventListener('change', (e) => {
    const filtered = getFilteredImages()
    if (e.target.checked) {
      filtered.forEach(img => selectedIds.add(img.id))
    } else {
      filtered.forEach(img => selectedIds.delete(img.id))
    }
    renderGrid()
  })

  // 搜索
  promptSearch.addEventListener('input', () => {
    renderGrid()
  })

  // 批量复制提示词
  btnCopyPrompts.addEventListener('click', () => {
    const selectedImages = allImages.filter(img => selectedIds.has(img.id))
    if (selectedImages.length === 0) return alert('请先勾选图片！')
    const text = selectedImages.map((img, i) => `【图${i + 1} - ${img.platformName}】\nPrompt: ${img.prompt || '无'}\n`).join('\n')
    navigator.clipboard.writeText(text)
    alert(`已复制 ${selectedImages.length} 个提示词到剪贴板！`)
  })

  // 批量下载本地
  btnBatchDownload.addEventListener('click', () => {
    const selectedImages = allImages.filter(img => selectedIds.has(img.id))
    if (selectedImages.length === 0) return alert('请先勾选需要下载的图片！')
    chrome.runtime.sendMessage({
      type: 'DOWNLOAD_IMAGES',
      items: selectedImages
    }, (res) => {
      if (res?.ok) alert(`已成功开始下载 ${res.count} 张图片！`)
    })
  })

  // 一键同步至 SaaS 素材库
  btnSyncSaas.addEventListener('click', () => {
    const selectedImages = allImages.filter(img => selectedIds.has(img.id))
    if (selectedImages.length === 0) return alert('请先勾选需要推送到 SaaS 的图片！')

    syncProgressBar.style.display = 'block'
    progressFill.style.width = '30%'
    progressStatus.textContent = `准备推送 ${selectedImages.length} 张图片到 SaaS 素材库...`

    chrome.runtime.sendMessage({
      type: 'SYNC_TO_SAAS',
      items: selectedImages,
      folderId: saasFolderSelect.value,
      autoTag: autoTagCheck.checked
    }, (res) => {
      progressFill.style.width = '100%'
      if (res?.ok) {
        progressStatus.textContent = `✅ 成功同步 ${selectedImages.length} 张图片至 SaaS 素材库！`
        setTimeout(() => { syncProgressBar.style.display = 'none'; progressFill.style.width = '0%' }, 3000)
      } else {
        progressStatus.textContent = `❌ 同步失败: ${res?.error || 'SaaS 端连接异常'}`
      }
    })
  })
})
