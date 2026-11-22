// 由 scripts/build-media-publish.ts 从 TypeScript 源码生成。
                                                                                                          

const fs                           = require('node:fs')
const crypto                               = require('node:crypto')
const path                             = require('node:path')

const operations = ['getCapabilities', 'submitPublish', 'queryPublishOptions', 'getPlatformIdentity', 'getPublishState', 'cancelPublish', 'resumePublish', 'checkPublishStatus']         
                                              
                                                                                                                                                                       
                                                                                                                                                                 
                                                                                                                            
                                                                                                                                                                                              

class MediaPublishWorker {
          service                       
          initializing = false
          generators                                                                      
          wordParser                                            
          conversationDeleter                             

  async receive(value         )                {
    const request = value                        
    if (!request || typeof request.id !== 'string' || typeof request.operation !== 'string') return
    try {
      let result         
      if (request.operation === 'initialize') result = await this.initialize(request.payload                  )
      else if (request.operation === 'parseWord') {
        const input = request.payload                          
        if (!this.wordParser) result = { ok: false, error: { message: '当前能力包尚未支持 Word 导入，请更新能力包。' } }
        else {
          try {
            if (!(input?.bytes instanceof Uint8Array) || !input.bytes.length || input.bytes.length > 30 * 1024 * 1024) throw new Error('文件无效')
            result = { ok: true, data: this.wordParser({ bytes: input.bytes }) }
          } catch { result = { ok: false, error: { message: 'Word 导入失败，请选择有效且不超过 30 MB 的 .docx 文件。' } } }
        }
      }
      else if (request.operation === 'deleteDoubaoConversation') {
        const input = request.payload                                                
        if (!this.conversationDeleter) result = { ok: false, error: { message: '当前能力包尚未支持删除会话，请更新能力包。' } }
        else if (typeof input?.cookie !== 'string' || !input.cookie || typeof input?.conversationId !== 'string' || !/^[a-zA-Z0-9]{6,40}$/.test(input.conversationId)) {
          result = { ok: false, error: { message: '会话删除参数无效。' } }
        } else {
          try { result = { ok: true, data: await this.conversationDeleter({ cookie: input.cookie, conversationId: input.conversationId, timeoutMs: 60000 }) } }
          catch (error) {
            const known = error                                       
            result = { ok: false, error: { message: known?.name === 'DoubaoError' && typeof known.message === 'string' ? known.message : '删除豆包会话失败，请检查账号登录状态后重试。' } }
          }
        }
      }
      else if (request.operation === 'generateAi') {
        const input = request.payload                                                                                                                           
        const generate = this.generators && Object.hasOwn(this.generators, input.kind) ? this.generators[input.kind] : undefined
        if (!generate) result = { ok: false, error: { message: '当前能力包尚未支持豆包创作，请更新能力包。' } }
        else {
          try {
            const output = generate({ cookie: input.cookie, prompt: input.prompt, timeoutMs: 600000, ...(input.artifactId ? { artifactId: input.artifactId } : {}), ...(input.stream ? { stream: true } : {}) })
            if (input.stream && output && typeof (output                          )[Symbol.asyncIterator] === 'function') {
              let complete         
              for await (const event of output                          ) { process.send?.({ type: 'ai-event', id: request.id, event }); if ((event                     )?.type === 'complete') complete = (event                        ).result }
              if (!complete) throw new Error('流式创作未返回完整结果。')
              result = { ok: true, data: complete }
            } else result = { ok: true, data: await output }
          } catch (error) {
            const known = error                                                      
            result = { ok: false, error: { message: known?.name === 'DoubaoError' && typeof known.message === 'string' ? known.message : '豆包生成失败，请检查账号登录状态、额度或创作要求。' } }
          }
        }
      }
      else if (request.operation === 'dispose') {
        if (!this.service) throw new Error('尚未初始化')
        const input = request.payload                                
        result = await this.service.dispose(input)
      } else {
        if (!this.service || !operations.includes(request.operation)) throw new Error('操作不可用')
        const method = this.service[request.operation]                                        
        result = await method.call(this.service, request.payload)
      }
      process.send?.({ type: 'reply', id: request.id, result }, undefined, undefined, () => {
        if (request.operation === 'dispose') process.disconnect?.()
      })
    } catch {
      process.send?.({ type: 'reply', id: request.id, result: { ok: false, error: { code: 'MEDIA_RUNTIME_ERROR', message: '发布执行进程暂不可用，请核对任务状态后重试。', retryable: false } } })
    }
  }

          async initialize(input                )                   {
    if (this.service || this.initializing) throw new Error('重复初始化')
    this.initializing = true
    if (!input || !/^[a-zA-Z0-9._-]+\.cjs$/.test(input.entry.file)) throw new Error('入口无效')
    const file = path.resolve(input.directory, input.entry.file)
    if (path.dirname(file) !== path.resolve(input.directory)) throw new Error('入口越界')
    if (!Number.isSafeInteger(input.entry.bytes) || input.entry.bytes > 16 * 1024 * 1024 || fs.statSync(file).size !== input.entry.bytes) throw new Error('入口大小无效')
    const bytes = fs.readFileSync(file)
    if (bytes.length !== input.entry.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== input.entry.sha256) throw new Error('摘要不一致')
    const loaded          = require(file)
    if (!loaded || typeof loaded !== 'object') throw new Error('模块无效')
    const ai = loaded                                                                                                                                                                                                   
    this.wordParser = (loaded                                                                     ).parseWordDocument
    this.conversationDeleter = ai.deleteDoubaoConversation
    this.generators = { text: ai.generateDoubaoText, image: ai.generateDoubaoImages, music: ai.generateDoubaoMusic, article: ai.readDoubaoArticle }
    const entry = loaded                                                                                                                                 
    if (entry.apiVersion !== input.apiVersion || entry.packageVersion !== input.version || typeof entry.createMediaPlatform !== 'function') throw new Error('模块版本不一致')
    this.service = entry.createMediaPlatform({
      state: { mode: 'file', directory: input.stateDirectory, encryptionKey: new Uint8Array(input.encryptionKey) },
      onEvent: (event           ) => { process.send?.({ type: 'event', event }) }
    })
    for (const operation of operations) if (typeof this.service[operation] !== 'function') throw new Error('模块接口不完整')
    return { ok: true, data: { apiVersion: entry.apiVersion, packageVersion: entry.packageVersion } }
  }
}

const worker = new MediaPublishWorker()
process.on('message', value => { void worker.receive(value) })
process.on('disconnect', () => { process.exit(0) })


