// AI 生图嗅探与 SaaS 同步助手 - Background Service Worker
const sessionData = new Map()

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id

  if (message.type === 'AI_IMAGES_CAPTURED' && tabId) {
    sessionData.set(tabId, message)
    const count = message.items?.length || 0
    chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' })
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#3b82f6' })
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'DOWNLOAD_IMAGES') {
    const { items } = message
    if (Array.isArray(items)) {
      items.forEach((item, index) => {
        const ext = item.url.split('?')[0].split('.').pop() || 'png'
        const safePrompt = (item.prompt || 'ai_image').slice(0, 20).replace(/[\/\\:*?"<>|]/g, '_')
        const filename = `AI_Sniffer/${item.platformId || 'gen'}_${safePrompt}_${Date.now()}_${index + 1}.${ext}`
        chrome.downloads.download({
          url: item.url,
          filename: filename,
          conflictAction: 'uniquify'
        })
      })
    }
    sendResponse({ ok: true, count: items.length })
    return true
  }

  if (message.type === 'SYNC_TO_SAAS') {
    const { items, folderId, autoTag, saasEndpoint, token } = message
    // 异步推送至 SaaS 素材库接口
    (async () => {
      try {
        const payload = {
          source: 'plugin_ai_sniffer',
          folderId: folderId || 'default',
          autoTag: Boolean(autoTag),
          items: items.map(img => ({
            url: img.url,
            prompt: img.prompt,
            platform: img.platformId,
            width: img.width,
            height: img.height,
            timestamp: img.timestamp
          }))
        }
        
        // 发送给 SaaS (带鉴权请求头)
        const response = await fetch(saasEndpoint || 'http://localhost:3000/api/media-assets/sync-from-sniffer', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { 'Authorization': `Bearer ${token}` } : {})
          },
          body: JSON.stringify(payload)
        })

        const resData = await response.json().catch(() => ({}))
        sendResponse({ ok: response.ok, data: resData })
      } catch (err) {
        sendResponse({ ok: false, error: err.message || '网络连接失败，请检查 SaaS 服务运行状态' })
      }
    })()
    return true
  }
})
