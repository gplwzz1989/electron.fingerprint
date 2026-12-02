// 由 scripts/build-media-publish.ts 从 TypeScript 源码生成。


const fs                           = require('node:fs')
const crypto                               = require('node:crypto')
const path                             = require('node:path')

const operations = ['getCapabilities', 'submitPublish', 'queryPublishOptions', 'getPlatformIdentity', 'getPublishState', 'cancelPublish', 'resumePublish', 'checkPublishStatus']








class MediaPublishWorker {
                   verifications = new Map                                                                                                  ()
          service
          initializing = false
          generators
          chatGPTTextGenerator
          chatGPTImageGenerator
          wordParser
          conversationDeleter
          chatGPTConversationDeleter

          formatChatGPTImage(image                     )                                                                                                                        {
    const url = `data:${image.mimeType};base64,${image.base64}`
    return {
      id: image.id.startsWith('chatgpt-') ? image.id : `chatgpt-${image.id}`,
      mimeType: image.mimeType,
      width: image.width,
      height: image.height,
      url,
      originalUrl: url,
      previewUrl: url
    }
  }

          formatChatGPTResult(raw         )                                                                                                                                                                                                                                                           {
    const record = (raw && typeof raw === 'object' ? raw : {})
    const images = Array.isArray(record.images) ? record.images.map(image => this.formatChatGPTImage(image)) : []
    return {
      platform: 'chatgpt',
      ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
      text: typeof record.text === 'string' ? record.text : '',
      ...(typeof record.replyText === 'string' ? { replyText: record.replyText } : {}),
      images,
      music: [],
      ...(record.conversation?.id ? { conversation: record.conversation } : {})
    }
  }

  async receive(value         )                {
    if (value && typeof value === 'object' && 'type' in value && value.type === 'verification-reply' && 'id' in value && typeof value.id === 'string') {
      const pending = this.verifications.get(value.id)
      if (!pending) return
      if ('result' in value && value.result && typeof value.result === 'object' && 'ok' in value.result && value.result.ok === true && 'data' in value.result && value.result.data && typeof value.result.data === 'object' && 'session' in value.result.data) pending.resolve(value.result.data                             )
      else pending.reject(new Error('平台自动验证未完成。'))
      return
    }
    const request = value
    if (!request || typeof request.id !== 'string' || typeof request.operation !== 'string') return
    try {
      let result
      if (request.operation === 'initialize') result = await this.initialize(request.payload                  )
      else if (request.operation === 'interaction') {
        const input = request.payload
        const api = (this.service                                                                                                               )?.interaction
        const allowed = ['getCapabilities','listConversations','getConversation','listMessages','listCommentedContents','listComments','sendMessage','sendComment','startSubscription','getSubscriptionState','readEvents','acknowledgeEvents','stopSubscription','getAnalyticsCapabilities','collectAccountAnalytics']
        result = api && allowed.includes(input.method) && typeof api[input.method] === 'function' ? await api[input.method](input.args)
          : { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: '请更新互动能力包。' } }
      }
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
      else if (request.operation === 'deleteChatGPTConversation') {
        const input = request.payload
        if (!this.chatGPTConversationDeleter) result = { ok: false, error: { message: '当前能力包尚未支持 ChatGPT 会话管理，请更新能力包。' } }
        else if (typeof input?.cookie !== 'string' || !input.cookie || typeof input?.conversationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.conversationId)) {
          result = { ok: false, error: { message: 'ChatGPT 会话处理参数无效。' } }
        } else {
          try {
            result = {
              ok: true,
              data: await this.chatGPTConversationDeleter({
                cookie: input.cookie,
                conversationId: input.conversationId,
                timeoutMs: input.timeoutMs ?? 60000,
                ...(typeof input.userAgent === 'string' && input.userAgent.trim() ? { userAgent: input.userAgent.trim() } : {})
              })
            }
          } catch (error) {
            const known = error
            result = { ok: false, error: { message: known?.name === 'ChatGPTError' && typeof known.message === 'string' ? known.message : '删除 ChatGPT 会话失败，请检查账号登录状态后重试。' } }
          }
        }
      }
      else if (request.operation === 'generateAi') {
        const input = request.payload
        const isChatGPT = input?.platform === 'chatgpt'
        const generate = isChatGPT
          ? (input.kind === 'text' ? this.chatGPTTextGenerator : input.kind === 'image' ? this.chatGPTImageGenerator : undefined)
          : (this.generators && Object.hasOwn(this.generators, input.kind) ? this.generators[input.kind] : undefined)
        if (!generate) {
          const unavailableMessage = isChatGPT
            ? (input.kind === 'text' ? '当前能力包尚未支持 ChatGPT 文章创作，请更新能力包。' : input.kind === 'image' ? '当前能力包尚未支持 ChatGPT 图片创作，请更新能力包。' : 'ChatGPT 暂不支持该创作类型。')
            : '当前能力包尚未支持豆包创作，请更新能力包。'
          result = { ok: false, error: { message: unavailableMessage } }
        } else {
          try {
            const output = generate({
              cookie: input.cookie,
              prompt: input.prompt,
              timeoutMs: 600000,
              ...(!isChatGPT && input.artifactId ? { artifactId: input.artifactId } : {}),
              ...(isChatGPT && typeof input.userAgent === 'string' && input.userAgent.trim() ? { userAgent: input.userAgent.trim() } : {}),
              ...(input.stream ? { stream: true } : {})
            })
            if (input.stream && output && typeof (output                          )[Symbol.asyncIterator] === 'function') {
              let complete
              for await (const rawEvent of output                          ) {
                const eventRecord = (rawEvent && typeof rawEvent === 'object' ? rawEvent : {})
                if (isChatGPT) {
                  if (eventRecord.type === 'image' && eventRecord.image) {
                    process.send?.({ type: 'ai-event', id: request.id, event: { type: 'image', image: this.formatChatGPTImage(eventRecord.image) } })
                    continue
                  }
                  if (eventRecord.type === 'complete') {
                    complete = this.formatChatGPTResult(eventRecord.result)
                    process.send?.({ type: 'ai-event', id: request.id, event: { type: 'complete', result: complete } })
                    continue
                  }
                } else if (eventRecord.type === 'complete') {
                  complete = eventRecord.result
                }
                process.send?.({ type: 'ai-event', id: request.id, event: rawEvent })
              }
              if (!complete) throw new Error('流式创作未返回完整结果。')
              result = { ok: true, data: complete }
            } else {
              const rawResult = await output
              result = { ok: true, data: isChatGPT ? this.formatChatGPTResult(rawResult) : rawResult }
            }
          } catch (error) {
            const known = error
            const expectedError = isChatGPT ? 'ChatGPTError' : 'DoubaoError'
            const fallback = isChatGPT
              ? (input.kind === 'text' ? 'ChatGPT 文章创作失败，请检查账号登录状态、额度或创作要求。' : 'ChatGPT 图片生成失败，请检查账号登录状态、额度或创作要求。')
              : '豆包生成失败，请检查账号登录状态、额度或创作要求。'
            result = { ok: false, error: { message: known?.name === expectedError && typeof known.message === 'string' ? known.message : fallback } }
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
    this.chatGPTTextGenerator = ai.generateChatGPTText
    this.chatGPTImageGenerator = ai.generateChatGPTImages
    this.chatGPTConversationDeleter = ai.deleteChatGPTConversation
    this.generators = { text: ai.generateDoubaoText, image: ai.generateDoubaoImages, music: ai.generateDoubaoMusic, article: ai.readDoubaoArticle }
    const entry = loaded
    if (entry.apiVersion !== input.apiVersion || entry.packageVersion !== input.version || typeof entry.createMediaPlatform !== 'function') throw new Error('模块版本不一致')
    this.service = entry.createMediaPlatform({
      inputCapabilities: ['video-vertical-cover-v1'],
      ...(input.browserVerification ? { verifyPublication: (request                            , signal             ) => this.verify(request, signal) } : {}),
      state: { mode: 'file', directory: input.stateDirectory, encryptionKey: new Uint8Array(input.encryptionKey) },
      ...{ onInteractionAvailable: (notice                    ) => process.send?.({ type: 'interaction-available', ...notice }) },
      onEvent: (event           ) => { process.send?.({ type: 'event', event }) }
    })
    for (const operation of operations) if (typeof this.service[operation] !== 'function') throw new Error('模块接口不完整')
    return { ok: true, data: { apiVersion: entry.apiVersion, packageVersion: entry.packageVersion } }
  }

          async verify(request                            , signal             )                                     {
    signal.throwIfAborted()
    if (!process.connected || this.verifications.has(request.requestId)) throw new Error('平台验证通道不可用。')
    let timer
    const cancel = () => {
      process.send?.({ type: 'verification-cancel', id: request.requestId })
      this.verifications.get(request.requestId)?.reject(new Error('平台验证已取消或超时。'))
    }
    try {
      return await new Promise                           ((resolve, reject) => {
        this.verifications.set(request.requestId, { resolve, reject })
        signal.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(cancel, 75000)
        process.send?.({ type: 'verification-request', request }, undefined, undefined, error => { if (error) cancel() })
        if (signal.aborted) cancel()
      })
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', cancel); this.verifications.delete(request.requestId)
    }
  }
}

const worker = new MediaPublishWorker()
process.on('message', value => { void worker.receive(value) })
process.on('disconnect', () => { process.exit(0) })
