type Point = { x: number; y: number }
type BrowserContents = {
  getURL(): string
  isDestroyed(): boolean
  executeJavaScript(code: string): Promise<unknown>
}
type BrowserEvent = { type: 'progress' | 'image'; message?: string; image?: { id: string; url: string; originalUrl: string; mimeType: string; width: number; height: number } }
type BrowserResult = { conversationId: string; images: Array<{ id: string; url: string; originalUrl: string; mimeType: string; width: number; height: number }> }

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** 通过 ChatGPT 官方页面提交图片请求，由页面自身完成登录校验和安全挑战。 */
class ChatGPTImageBrowser {
  private readonly webContents: BrowserContents
  private readonly humanoidClick: (webContents: BrowserContents, selectorOrPoint: string | Point) => Promise<void>
  private readonly humanoidType: (webContents: BrowserContents, text: string) => Promise<void>

  constructor(input: {
    webContents: BrowserContents
    humanoidClick: (webContents: BrowserContents, selectorOrPoint: string | Point) => Promise<void>
    humanoidType: (webContents: BrowserContents, text: string) => Promise<void>
  }) {
    this.webContents = input.webContents
    this.humanoidClick = input.humanoidClick
    this.humanoidType = input.humanoidType
  }

  async generate(input: { prompt: string; timeoutMs?: number; onEvent?: (event: BrowserEvent) => void }): Promise<BrowserResult> {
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
    let images: BrowserResult['images'] = []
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

  private async waitForComposer(deadline: number): Promise<void> {
    while (Date.now() < deadline) {
      if (this.webContents.isDestroyed()) throw new Error('ChatGPT 页面已关闭，请重试。')
      const ready = await this.webContents.executeJavaScript(`(async()=>{try{const session=await(await fetch('/api/auth/session',{headers:{accept:'application/json'}})).json();const composer=[...document.querySelectorAll('[contenteditable="true"],textarea')].some(el=>{const r=el.getBoundingClientRect();return r.width&&r.height&&(el.getAttribute('aria-label')||el.getAttribute('data-placeholder')||'').match(/ChatGPT|询问|message/i)});return{authenticated:typeof session.accessToken==='string'&&!!session.accessToken,composer}}catch{return{authenticated:false,composer:false}}})()`) as { authenticated?: boolean; composer?: boolean }
      if (ready?.authenticated === false && ready?.composer) throw new Error('ChatGPT 登录已失效，请先在账号页面重新登录。')
      if (ready?.authenticated && ready?.composer) return
      await wait(500)
    }
    throw new Error('ChatGPT 页面未能就绪，请检查账号登录状态。')
  }

  private async waitForButton(labels: string[], deadline: number): Promise<void> {
    while (Date.now() < deadline) {
      if (await this.buttonPoint(labels)) return
      await wait(250)
    }
    throw new Error('ChatGPT 页面缺少图片生成操作，请更新客户端后重试。')
  }

  private async waitForConversation(deadline: number): Promise<string> {
    while (Date.now() < deadline) {
      const match = this.webContents.getURL().match(/\/c\/([a-f0-9-]{36})(?:[/?#]|$)/i)
      if (match) return match[1]
      await wait(250)
    }
    throw new Error('ChatGPT 未创建本次临时会话。')
  }

  private async readPoint(predicate: string): Promise<Point | null> {
    const source = `(() => {const elements=[...document.querySelectorAll('[contenteditable="true"],textarea')];const el=elements.find(${predicate});if(!el)return null;const r=el.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`
    try { return await this.webContents.executeJavaScript(source) as Point | null } catch { return null }
  }

  private async buttonPoint(labels: string[]): Promise<Point | null> {
    const patterns = JSON.stringify(labels)
    const source = `(() => {const labels=${patterns};const elements=[...document.querySelectorAll('button,[role="button"],[role="menuitem"]')];const el=elements.find(node=>{const r=node.getBoundingClientRect();if(!r.width||!r.height||node.disabled)return false;const text=[node.getAttribute('aria-label'),node.getAttribute('title'),node.innerText].filter(Boolean).join(' ');return labels.some(label=>text.toLowerCase().includes(label.toLowerCase()))});if(!el)return null;const r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`
    try { return await this.webContents.executeJavaScript(source) as Point | null } catch { return null }
  }

  private async clickButton(labels: string[]): Promise<void> {
    const point = await this.buttonPoint(labels)
    if (!point) throw new Error('ChatGPT 页面操作项当前不可用。')
    await this.humanoidClick(this.webContents, point)
  }

  private async clickConversationMenu(): Promise<void> {
    const source = `(() => {const mains=[...document.querySelectorAll('main')];const root=mains.at(-1)||document;const buttons=[...root.querySelectorAll('button')];const el=buttons.find(node=>{const r=node.getBoundingClientRect();const text=[node.getAttribute('aria-label'),node.getAttribute('title'),node.innerText].filter(Boolean).join(' ');return r.width&&r.height&&/聊天操作|chat options/i.test(text)});if(!el)return null;const r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`
    const point = await this.webContents.executeJavaScript(source) as Point | null
    if (!point) throw new Error('未找到 ChatGPT 会话操作菜单。')
    await this.humanoidClick(this.webContents, point)
  }

  private async readPageState(): Promise<{ ready: boolean; progress?: string; failure?: string; verification?: boolean }> {
    const source = `(() => {const images=[...document.querySelectorAll('img')].filter(img=>/已生成图像|generated image/i.test(img.alt||''));const text=[...document.querySelectorAll('[role="status"],[aria-live="polite"]')].map(el=>el.innerText||'').join(' ');const pageText=document.body?.innerText||'';const progress=pageText.split('\\n').find(line=>/正在.*(?:创建|生成).*(?:\\d{1,3}%|$)/.test(line))?.trim().slice(0,80)||'';const verification=/验证你是真人|完成安全验证|verify you are human|complete the captcha|checking your browser/i.test(pageText);const failure=/登录已失效|验证失败|暂时无法|生成失败/i.test(text)?'ChatGPT 图片生成失败，请检查账号登录状态或稍后重试。':undefined;return{ready:images.some(img=>img.complete&&img.naturalWidth>0),progress:progress||undefined,failure,verification}})()`
    try { return await this.webContents.executeJavaScript(source) as { ready: boolean; progress?: string; failure?: string; verification?: boolean } } catch { return { ready: false } }
  }

  private async readGeneratedImages(conversationId: string): Promise<BrowserResult['images']> {
    const source = `(() => {const id=${JSON.stringify(conversationId)};return (async()=>{const images=[...document.querySelectorAll('img')].filter(img=>/已生成图像|generated image/i.test(img.alt||'')&&img.complete&&img.naturalWidth>0);const output=[];const seen=new Set();for(let i=0;i<images.length;i++){const img=images[i];const source=img.currentSrc||img.src;if(!source||seen.has(source))continue;seen.add(source);const response=await fetch(source);if(!response.ok)continue;const blob=await response.blob();if(!/^image\\/(png|jpeg|webp)$/.test(blob.type)||blob.size>20*1024*1024)continue;const data=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result||'').split(',')[1]||'');reader.onerror=()=>resolve('');reader.readAsDataURL(blob)});if(!data)continue;output.push({id:'chatgpt-'+id+'-'+(i+1),mimeType:blob.type,width:img.naturalWidth,height:img.naturalHeight,base64:data})}return output})()})()`
    try {
      const values = await this.webContents.executeJavaScript(source) as Array<{ id: string; mimeType: string; width: number; height: number; base64: string }>
      return values.map(value => {
        const url = `data:${value.mimeType};base64,${value.base64}`
        return { id: value.id, url, originalUrl: url, mimeType: value.mimeType, width: value.width, height: value.height }
      })
    } catch { return [] }
  }

  private async waitForConversationRemoval(conversationId: string, deadline: number): Promise<boolean> {
    while (Date.now() < deadline) {
      if (this.webContents.isDestroyed()) return false
      if (!this.webContents.getURL().includes(`/c/${conversationId}`)) return true
      const exists = await this.webContents.executeJavaScript(`(() => [...document.querySelectorAll('a[href]')].some(link => {try{return new URL(link.href,location.href).pathname.endsWith('/c/'+${JSON.stringify(conversationId)})}catch{return false}}))()`).catch(() => true)
      if (exists === false) return true
      await wait(300)
    }
    return false
  }

  private async deleteConversation(conversationId: string): Promise<boolean> {
    if (!/^[a-f0-9-]{36}$/i.test(conversationId)) return false
    const source = `(() => {const id=${JSON.stringify(conversationId)};return (async()=>{try{const session=await(await fetch('/api/auth/session',{headers:{accept:'application/json'}})).json();if(typeof session.accessToken!=='string'||!session.accessToken)return false;const response=await fetch('/backend-api/conversation/id/'+encodeURIComponent(id)+'?delete_generated_artifacts=true&delete_uploaded_artifacts=true',{method:'DELETE',headers:{authorization:'Bearer '+session.accessToken}});if(!response.ok)return false;const text=await response.text();if(!text)return true;try{const body=JSON.parse(text);return body.deleted!==false&&body.success!==false&&body.ok!==false}catch{return false}}catch{return false}})()})()`
    try {
      if (await this.webContents.executeJavaScript(source) as boolean) return true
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
