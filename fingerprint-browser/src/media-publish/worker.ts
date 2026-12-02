import type { MediaPlatformConfig, MediaPlatformService, PublishVerificationRequest, PublishVerificationResult, TaskEvent } from '../../types/media-platform-api'

const fs: typeof import('node:fs') = require('node:fs')
const crypto: typeof import('node:crypto') = require('node:crypto')
const path: typeof import('node:path') = require('node:path')

const operations = ['getCapabilities', 'submitPublish', 'queryPublishOptions', 'getPlatformIdentity', 'getPublishState', 'cancelPublish', 'resumePublish', 'checkPublishStatus'] as const
type CoreOperation = typeof operations[number]
interface WorkerRequest { id: string; operation: CoreOperation | 'interaction' | 'initialize' | 'dispose' | 'generateAi' | 'parseWord' | 'deleteDoubaoConversation' | 'deleteChatGPTConversation'; payload: unknown }
type AiFunction = (input: { cookie: string; prompt: string; timeoutMs: number; stream?: true; artifactId?: string; userAgent?: string }) => Promise<unknown> | AsyncIterable<unknown>
type ConversationDeleteFunction = (input: { cookie: string; conversationId: string; timeoutMs: number; userAgent?: string }) => Promise<unknown>
interface ChatGPTImagePayload { id: string; mimeType: string; width: number; height: number; base64: string }
interface ChatGPTResultPayload { platform?: string; kind?: string; text?: string; replyText?: string; conversation?: { id: string }; images?: ChatGPTImagePayload[] }
interface Initialization { directory: string; entry: { file: string; sha256: string; bytes: number }; version: string; apiVersion: string; stateDirectory: string; encryptionKey: Uint8Array; browserVerification?: boolean }

class MediaPublishWorker {
  private readonly verifications = new Map<string, { resolve: (result: PublishVerificationResult) => void; reject: (error: Error) => void }>()
  private service?: MediaPlatformService
  private initializing = false
  private generators?: Partial<Record<'text' | 'image' | 'music' | 'article', AiFunction>>
  private chatGPTTextGenerator?: AiFunction
  private chatGPTImageGenerator?: AiFunction
  private wordParser?: (input: { bytes: Uint8Array }) => unknown
  private conversationDeleter?: ConversationDeleteFunction
  private chatGPTConversationDeleter?: ConversationDeleteFunction

  private formatChatGPTImage(image: ChatGPTImagePayload): { id: string; mimeType: string; width: number; height: number; url: string; originalUrl: string; previewUrl: string } {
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

  private formatChatGPTResult(raw: unknown): { platform: 'chatgpt'; kind?: string; text: string; replyText?: string; images: Array<{ id: string; mimeType: string; width: number; height: number; url: string; originalUrl: string; previewUrl: string }>; music: []; conversation?: { id: string } } {
    const record = (raw && typeof raw === 'object' ? raw : {}) as ChatGPTResultPayload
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

  async receive(value: unknown): Promise<void> {
    if (value && typeof value === 'object' && 'type' in value && value.type === 'verification-reply' && 'id' in value && typeof value.id === 'string') {
      const pending = this.verifications.get(value.id)
      if (!pending) return
      if ('result' in value && value.result && typeof value.result === 'object' && 'ok' in value.result && value.result.ok === true && 'data' in value.result && value.result.data && typeof value.result.data === 'object' && 'session' in value.result.data) pending.resolve(value.result.data as PublishVerificationResult)
      else pending.reject(new Error('平台自动验证未完成。'))
      return
    }
    const request = value as WorkerRequest | null
    if (!request || typeof request.id !== 'string' || typeof request.operation !== 'string') return
    try {
      let result: unknown
      if (request.operation === 'initialize') result = await this.initialize(request.payload as Initialization)
      else if (request.operation === 'interaction') {
        const input = request.payload as { method: string; args: unknown }
        const api = (this.service as (MediaPlatformService & { interaction?: Record<string, (value: unknown) => Promise<unknown>> }) | undefined)?.interaction
        const allowed = ['getCapabilities','listConversations','getConversation','listMessages','listCommentedContents','listComments','sendMessage','sendComment','startSubscription','getSubscriptionState','readEvents','acknowledgeEvents','stopSubscription','getAnalyticsCapabilities','collectAccountAnalytics']
        result = api && allowed.includes(input.method) && typeof api[input.method] === 'function' ? await api[input.method](input.args)
          : { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: '请更新互动能力包。' } }
      }
      else if (request.operation === 'parseWord') {
        const input = request.payload as { bytes?: Uint8Array }
        if (!this.wordParser) result = { ok: false, error: { message: '当前能力包尚未支持 Word 导入，请更新能力包。' } }
        else {
          try {
            if (!(input?.bytes instanceof Uint8Array) || !input.bytes.length || input.bytes.length > 30 * 1024 * 1024) throw new Error('文件无效')
            result = { ok: true, data: this.wordParser({ bytes: input.bytes }) }
          } catch { result = { ok: false, error: { message: 'Word 导入失败，请选择有效且不超过 30 MB 的 .docx 文件。' } } }
        }
      }
      else if (request.operation === 'deleteDoubaoConversation') {
        const input = request.payload as { cookie?: string; conversationId?: string }
        if (!this.conversationDeleter) result = { ok: false, error: { message: '当前能力包尚未支持删除会话，请更新能力包。' } }
        else if (typeof input?.cookie !== 'string' || !input.cookie || typeof input?.conversationId !== 'string' || !/^[a-zA-Z0-9]{6,40}$/.test(input.conversationId)) {
          result = { ok: false, error: { message: '会话删除参数无效。' } }
        } else {
          try { result = { ok: true, data: await this.conversationDeleter({ cookie: input.cookie, conversationId: input.conversationId, timeoutMs: 60000 }) } }
          catch (error) {
            const known = error as { name?: string; message?: string }
            result = { ok: false, error: { message: known?.name === 'DoubaoError' && typeof known.message === 'string' ? known.message : '删除豆包会话失败，请检查账号登录状态后重试。' } }
          }
        }
      }
      else if (request.operation === 'deleteChatGPTConversation') {
        const input = request.payload as { cookie?: string; conversationId?: string; timeoutMs?: number; userAgent?: string }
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
            const known = error as { name?: string; message?: string }
            result = { ok: false, error: { message: known?.name === 'ChatGPTError' && typeof known.message === 'string' ? known.message : '删除 ChatGPT 会话失败，请检查账号登录状态后重试。' } }
          }
        }
      }
      else if (request.operation === 'generateAi') {
        const input = request.payload as { platform?: 'doubao' | 'chatgpt'; kind: 'text' | 'image' | 'music' | 'article'; cookie: string; prompt: string; stream?: boolean; artifactId?: string; userAgent?: string }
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
            if (input.stream && output && typeof (output as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
              let complete: unknown
              for await (const rawEvent of output as AsyncIterable<unknown>) {
                const eventRecord = (rawEvent && typeof rawEvent === 'object' ? rawEvent : {}) as { type?: string; image?: ChatGPTImagePayload; result?: unknown }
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
            const known = error as { name?: string; message?: string; code?: string }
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
        const input = request.payload as { mode: 'drain' | 'cancel' }
        result = await this.service.dispose(input)
      } else {
        if (!this.service || !operations.includes(request.operation)) throw new Error('操作不可用')
        const method = this.service[request.operation] as (input: unknown) => Promise<unknown>
        result = await method.call(this.service, request.payload)
      }
      process.send?.({ type: 'reply', id: request.id, result }, undefined, undefined, () => {
        if (request.operation === 'dispose') process.disconnect?.()
      })
    } catch {
      process.send?.({ type: 'reply', id: request.id, result: { ok: false, error: { code: 'MEDIA_RUNTIME_ERROR', message: '发布执行进程暂不可用，请核对任务状态后重试。', retryable: false } } })
    }
  }

  private async initialize(input: Initialization): Promise<unknown> {
    if (this.service || this.initializing) throw new Error('重复初始化')
    this.initializing = true
    if (!input || !/^[a-zA-Z0-9._-]+\.cjs$/.test(input.entry.file)) throw new Error('入口无效')
    const file = path.resolve(input.directory, input.entry.file)
    if (path.dirname(file) !== path.resolve(input.directory)) throw new Error('入口越界')
    if (!Number.isSafeInteger(input.entry.bytes) || input.entry.bytes > 16 * 1024 * 1024 || fs.statSync(file).size !== input.entry.bytes) throw new Error('入口大小无效')
    const bytes = fs.readFileSync(file)
    if (bytes.length !== input.entry.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== input.entry.sha256) throw new Error('摘要不一致')
    const loaded: unknown = require(file)
    if (!loaded || typeof loaded !== 'object') throw new Error('模块无效')
    const ai = loaded as { generateDoubaoText?: AiFunction; generateDoubaoImages?: AiFunction; generateDoubaoMusic?: AiFunction; readDoubaoArticle?: AiFunction; deleteDoubaoConversation?: ConversationDeleteFunction; generateChatGPTText?: AiFunction; generateChatGPTImages?: AiFunction; deleteChatGPTConversation?: ConversationDeleteFunction }
    this.wordParser = (loaded as { parseWordDocument?: (input: { bytes: Uint8Array }) => unknown }).parseWordDocument
    this.conversationDeleter = ai.deleteDoubaoConversation
    this.chatGPTTextGenerator = ai.generateChatGPTText
    this.chatGPTImageGenerator = ai.generateChatGPTImages
    this.chatGPTConversationDeleter = ai.deleteChatGPTConversation
    this.generators = { text: ai.generateDoubaoText, image: ai.generateDoubaoImages, music: ai.generateDoubaoMusic, article: ai.readDoubaoArticle }
    const entry = loaded as { apiVersion?: string; packageVersion?: string; createMediaPlatform?: (config: MediaPlatformConfig) => MediaPlatformService }
    if (entry.apiVersion !== input.apiVersion || entry.packageVersion !== input.version || typeof entry.createMediaPlatform !== 'function') throw new Error('模块版本不一致')
    this.service = entry.createMediaPlatform({
      inputCapabilities: ['video-vertical-cover-v1'],
      ...(input.browserVerification ? { verifyPublication: (request: PublishVerificationRequest, signal: AbortSignal) => this.verify(request, signal) } : {}),
      state: { mode: 'file', directory: input.stateDirectory, encryptionKey: new Uint8Array(input.encryptionKey) },
      ...{ onInteractionAvailable: (notice: {streamKey:string}) => process.send?.({ type: 'interaction-available', ...notice }) },
      onEvent: (event: TaskEvent) => { process.send?.({ type: 'event', event }) }
    })
    for (const operation of operations) if (typeof this.service[operation] !== 'function') throw new Error('模块接口不完整')
    return { ok: true, data: { apiVersion: entry.apiVersion, packageVersion: entry.packageVersion } }
  }

  private async verify(request: PublishVerificationRequest, signal: AbortSignal): Promise<PublishVerificationResult> {
    signal.throwIfAborted()
    if (!process.connected || this.verifications.has(request.requestId)) throw new Error('平台验证通道不可用。')
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => {
      process.send?.({ type: 'verification-cancel', id: request.requestId })
      this.verifications.get(request.requestId)?.reject(new Error('平台验证已取消或超时。'))
    }
    try {
      return await new Promise<PublishVerificationResult>((resolve, reject) => {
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

