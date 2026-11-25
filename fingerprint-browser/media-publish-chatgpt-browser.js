// 由 scripts/build-media-publish.ts 从 TypeScript 源码生成。









const wait = (ms        )                => new Promise(resolve => setTimeout(resolve, ms))

/** 通过 ChatGPT 官方页面提交图片请求，由页面自身完成登录校验和安全挑战。 */
class ChatGPTImageBrowser {
                   webContents
                   humanoidClick
                   humanoidType

  constructor(input



   ) {
    this.webContents = input.webContents
    this.humanoidClick = input.humanoidClick
    this.humanoidType = input.humanoidType
  }

  async generate(input                                                                                 )                         {
    if (typeof input?.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 10000) throw new Error('请输入一万字以内的图片创作要求。')
    const deadline = Date.now() + (input.timeoutMs ?? 600000)
    await this.waitForComposer(deadline)
    input.onEvent?.({ type: 'progress', message: '正在打开 ChatGPT 图片生成工具。' })
    await this.clickButton(['添加文件等内容', 'Add files and more', 'Add files'])
    await this.waitForButton(['创建图像', 'Create image'], deadline)
    await this.clickButton(['创建图像', 'Create image'])
    const composer = await this.readPoint("el => el.matches('[contenteditable=true], textarea') && (el.getAttribute('aria-label') || el.getAttribute('data-placeholder') || '').match(/ChatGPT|询问|message/i)")
    if (!composer) throw new Error('未找到 ChatGPT 图片创作输入框。')
    await this.humanoidClick(this.webContents, composer)
    await this.humanoidType(this.webContents, input.prompt)
    await this.waitForButton(['发送', 'Send'], deadline)
    await this.clickButton(['发送', 'Send'])
    const conversationId = await this.waitForConversation(deadline)
    input.onEvent?.({ type: 'progress', message: 'ChatGPT 已接收图片请求，正在生成图片。' })
    let previousProgress = ''
    let images                          = []
    while (Date.now() < deadline) {
      if (this.webContents.isDestroyed()) throw new Error('ChatGPT 页面已关闭，图片生成已中断。')
      const state = await this.readPageState()
      if (state.verification && previousProgress !== 'verification') {
        input.onEvent?.({ type: 'progress', message: 'ChatGPT 要求完成页面安全验证，请在打开的账号页面按提示操作。' })
        previousProgress = 'verification'
      } else if (!state.verification && state.progress && state.progress !== previousProgress) {
        previousProgress = state.progress
        input.onEvent?.({ type: 'progress', message: `ChatGPT：${state.progress}` })
      }
      if (state.ready) {
        images = await this.readGeneratedImages(conversationId)
        if (images.length) break
      }
      if (state.failure) throw new Error(state.failure)
      await wait(800)
    }
    if (!images.length) throw new Error('ChatGPT 图片生成超时，请检查账号页面后重试。')
    return { conversationId, images }
  }

          async waitForComposer(deadline        )                {
    while (Date.now() < deadline) {
      if (this.webContents.isDestroyed()) throw new Error('ChatGPT 页面已关闭，请重试。')
      const ready = await this.webContents.executeJavaScript(`(async()=>{try{const session=await(await fetch('/api/auth/session',{headers:{accept:'application/json'}})).json();const composer=[...document.querySelectorAll('[contenteditable="true"],textarea')].some(el=>{const r=el.getBoundingClientRect();return r.width&&r.height&&(el.getAttribute('aria-label')||el.getAttribute('data-placeholder')||'').match(/ChatGPT|询问|message/i)});return{authenticated:typeof session.accessToken==='string'&&!!session.accessToken,composer}}catch{return{authenticated:false,composer:false}}})()`)
      if (ready?.authenticated === false && ready?.composer) throw new Error('ChatGPT 登录已失效，请先在账号页面重新登录。')
      if (ready?.authenticated && ready?.composer) return
      await wait(500)
    }
    throw new Error('ChatGPT 页面未能就绪，请检查账号登录状态。')
  }

          async waitForButton(labels          , deadline        )                {
    while (Date.now() < deadline) {
      if (await this.buttonPoint(labels)) return
      await wait(250)
    }
    throw new Error('ChatGPT 页面缺少图片生成操作，请更新客户端后重试。')
  }

          async waitForConversation(deadline        )                  {
    while (Date.now() < deadline) {
      const match = this.webContents.getURL().match(/\/c\/([a-f0-9-]{36})(?:[/?#]|$)/i)
      if (match) return match[1]
      await wait(250)
    }
    throw new Error('ChatGPT 未创建本次临时会话。')
  }

          async readPoint(predicate        )                        {
    const source = `(() => {const elements=[...document.querySelectorAll('[contenteditable="true"],textarea')];const el=elements.find(${predicate});if(!el)return null;const r=el.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`
    try { return await this.webContents.executeJavaScript(source)                 } catch { return null }
  }

          async buttonPoint(labels          )                        {
    const patterns = JSON.stringify(labels)
    const source = `(() => {const labels=${patterns};const elements=[...document.querySelectorAll('button,[role="button"],[role="menuitem"]')];const el=elements.find(node=>{const r=node.getBoundingClientRect();if(!r.width||!r.height||node.disabled)return false;const text=[node.getAttribute('aria-label'),node.getAttribute('title'),node.innerText].filter(Boolean).join(' ');return labels.some(label=>text.toLowerCase().includes(label.toLowerCase()))});if(!el)return null;const r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`
    try { return await this.webContents.executeJavaScript(source)                 } catch { return null }
  }

          async clickButton(labels          )                {
    const point = await this.buttonPoint(labels)
    if (!point) throw new Error('ChatGPT 页面操作项当前不可用。')
    await this.humanoidClick(this.webContents, point)
  }

          async clickConversationMenu()                {
    const source = `(() => {const mains=[...document.querySelectorAll('main')];const root=mains.at(-1)||document;const buttons=[...root.querySelectorAll('button')];const el=buttons.find(node=>{const r=node.getBoundingClientRect();const text=[node.getAttribute('aria-label'),node.getAttribute('title'),node.innerText].filter(Boolean).join(' ');return r.width&&r.height&&/聊天操作|chat options/i.test(text)});if(!el)return null;const r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`
    const point = await this.webContents.executeJavaScript(source)
    if (!point) throw new Error('未找到 ChatGPT 会话操作菜单。')
    await this.humanoidClick(this.webContents, point)
  }

          async readPageState()                                                                                           {
    const source = `(() => {const images=[...document.querySelectorAll('img')].filter(img=>/已生成图像|generated image/i.test(img.alt||''));const text=[...document.querySelectorAll('[role="status"],[aria-live="polite"]')].map(el=>el.innerText||'').join(' ');const pageText=document.body?.innerText||'';const progress=pageText.split('\\n').find(line=>/正在.*(?:创建|生成).*(?:\\d{1,3}%|$)/.test(line))?.trim().slice(0,80)||'';const verification=/验证你是真人|完成安全验证|verify you are human|complete the captcha|checking your browser/i.test(pageText);const failure=/登录已失效|验证失败|暂时无法|生成失败/i.test(text)?'ChatGPT 图片生成失败，请检查账号登录状态或稍后重试。':undefined;return{ready:images.some(img=>img.complete&&img.naturalWidth>0),progress:progress||undefined,failure,verification}})()`
    try { return await this.webContents.executeJavaScript(source)                                                                                    } catch { return { ready: false } }
  }

          async readGeneratedImages(conversationId        )                                   {
    const source = `(() => {const id=${JSON.stringify(conversationId)};return (async()=>{const images=[...document.querySelectorAll('img')].filter(img=>/已生成图像|generated image/i.test(img.alt||'')&&img.complete&&img.naturalWidth>0);const output=[];const seen=new Set();for(let i=0;i<images.length;i++){const img=images[i];const source=img.currentSrc||img.src;if(!source||seen.has(source))continue;seen.add(source);const response=await fetch(source);if(!response.ok)continue;const blob=await response.blob();if(!/^image\\/(png|jpeg|webp)$/.test(blob.type)||blob.size>20*1024*1024)continue;const data=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result||'').split(',')[1]||'');reader.onerror=()=>resolve('');reader.readAsDataURL(blob)});if(!data)continue;output.push({id:'chatgpt-'+id+'-'+(i+1),mimeType:blob.type,width:img.naturalWidth,height:img.naturalHeight,base64:data})}return output})()})()`
    try {
      const values = await this.webContents.executeJavaScript(source)
      return values.map(value => {
        const url = `data:${value.mimeType};base64,${value.base64}`
        return { id: value.id, url, originalUrl: url, mimeType: value.mimeType, width: value.width, height: value.height }
      })
    } catch { return [] }
  }

          async waitForConversationRemoval(conversationId        , deadline        )                   {
    while (Date.now() < deadline) {
      if (this.webContents.isDestroyed()) return false
      if (!this.webContents.getURL().includes(`/c/${conversationId}`)) return true
      const exists = await this.webContents.executeJavaScript(`(() => [...document.querySelectorAll('a[href]')].some(link => {try{return new URL(link.href,location.href).pathname.endsWith('/c/'+${JSON.stringify(conversationId)})}catch{return false}}))()`).catch(() => true)
      if (exists === false) return true
      await wait(300)
    }
    return false
  }

          async deleteConversation(conversationId        )                   {
    if (!/^[a-f0-9-]{36}$/i.test(conversationId)) return false
    const source = `(() => {const id=${JSON.stringify(conversationId)};return (async()=>{try{const session=await(await fetch('/api/auth/session',{headers:{accept:'application/json'}})).json();if(typeof session.accessToken!=='string'||!session.accessToken)return false;const response=await fetch('/backend-api/conversation/id/'+encodeURIComponent(id)+'?delete_generated_artifacts=true&delete_uploaded_artifacts=true',{method:'DELETE',headers:{authorization:'Bearer '+session.accessToken}});if(!response.ok)return false;const text=await response.text();if(!text)return true;try{const body=JSON.parse(text);return body.deleted!==false&&body.success!==false&&body.ok!==false}catch{return false}}catch{return false}})()})()`
    try {
      if (await this.webContents.executeJavaScript(source)           ) return true
    } catch {}
    try {
      await this.clickConversationMenu()
      await this.waitForButton(['删除', 'Delete'], Date.now() + 5000)
      await this.clickButton(['删除', 'Delete'])
      await this.waitForButton(['删除聊天', 'Delete chat'], Date.now() + 5000)
      await this.clickButton(['删除聊天', 'Delete chat'])
      return await this.waitForConversationRemoval(conversationId, Date.now() + 10000)
    } catch { return false }
  }
}

module.exports = { ChatGPTImageBrowser }
