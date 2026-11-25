import type { MediaPlatformConfig, MediaPlatformService, TaskEvent } from '../../types/media-platform-api'

const fs: typeof import('node:fs') = require('node:fs')
const crypto: typeof import('node:crypto') = require('node:crypto')
const path: typeof import('node:path') = require('node:path')

const operations = ['getCapabilities', 'submitPublish', 'queryPublishOptions', 'getPlatformIdentity', 'getPublishState', 'cancelPublish', 'resumePublish', 'checkPublishStatus'] as const
type CoreOperation = typeof operations[number]
interface WorkerRequest { id: string; operation: CoreOperation | 'initialize' | 'dispose' | 'generateAi' | 'parseWord' | 'deleteDoubaoConversation' | 'readChatGPTImages' | 'deleteChatGPTConversation'; payload: unknown }
type AiFunction = (input: { cookie: string; prompt: string; timeoutMs: number; stream?: true; artifactId?: string }) => Promise<unknown> | AsyncIterable<unknown>
type ConversationDeleteFunction = (input: { cookie: string; conversationId: string; timeoutMs: number }) => Promise<unknown>
type ChatGPTImagesFunction = (input: { cookie: string; conversationId: string; timeoutMs: number }) => Promise<unknown>
interface Initialization { directory: string; entry: { file: string; sha256: string; bytes: number }; version: string; apiVersion: string; stateDirectory: string; encryptionKey: Uint8Array }

class MediaPublishWorker {
  private service?: MediaPlatformService
  private initializing = false
  private generators?: Partial<Record<'text' | 'image' | 'music' | 'article', AiFunction>>
  private wordParser?: (input: { bytes: Uint8Array }) => unknown
  private conversationDeleter?: ConversationDeleteFunction
  private chatGPTImagesReader?: ChatGPTImagesFunction
  private chatGPTConversationDeleter?: ConversationDeleteFunction

  async receive(value: unknown): Promise<void> {
    const request = value as WorkerRequest | null
    if (!request || typeof request.id !== 'string' || typeof request.operation !== 'string') return
    try {
      let result: unknown
      if (request.operation === 'initialize') result = await this.initialize(request.payload as Initialization)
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
      else if (request.operation === 'readChatGPTImages' || request.operation === 'deleteChatGPTConversation') {
        const input = request.payload as { cookie?: string; conversationId?: string; timeoutMs?: number }
        const action = request.operation === 'readChatGPTImages' ? this.chatGPTImagesReader : this.chatGPTConversationDeleter
        const actionName = request.operation === 'readChatGPTImages' ? '读取 ChatGPT 图片' : '删除 ChatGPT 会话'
        if (!action) result = { ok: false, error: { message: '当前能力包尚未支持 ChatGPT 图片处理，请更新能力包。' } }
        else if (typeof input?.cookie !== 'string' || !input.cookie || typeof input?.conversationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.conversationId)) {
          result = { ok: false, error: { message: 'ChatGPT 会话处理参数无效。' } }
        } else {
          try { result = { ok: true, data: await action({ cookie: input.cookie, conversationId: input.conversationId, timeoutMs: input.timeoutMs ?? 60000 }) } }
          catch (error) {
            const known = error as { name?: string; message?: string }
            result = { ok: false, error: { message: known?.name === 'ChatGPTError' && typeof known.message === 'string' ? known.message : `${actionName}失败，请检查账号登录状态后重试。` } }
          }
        }
      }
      else if (request.operation === 'generateAi') {
        const input = request.payload as { kind: 'text' | 'image' | 'music' | 'article'; cookie: string; prompt: string; stream?: boolean; artifactId?: string }
        const generate = this.generators && Object.hasOwn(this.generators, input.kind) ? this.generators[input.kind] : undefined
        if (!generate) result = { ok: false, error: { message: '当前能力包尚未支持豆包创作，请更新能力包。' } }
        else {
          try {
            const output = generate({ cookie: input.cookie, prompt: input.prompt, timeoutMs: 600000, ...(input.artifactId ? { artifactId: input.artifactId } : {}), ...(input.stream ? { stream: true } : {}) })
            if (input.stream && output && typeof (output as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
              let complete: unknown
              for await (const event of output as AsyncIterable<unknown>) { process.send?.({ type: 'ai-event', id: request.id, event }); if ((event as { type?: string })?.type === 'complete') complete = (event as { result?: unknown }).result }
              if (!complete) throw new Error('流式创作未返回完整结果。')
              result = { ok: true, data: complete }
            } else result = { ok: true, data: await output }
          } catch (error) {
            const known = error as { name?: string; message?: string; code?: string }
            result = { ok: false, error: { message: known?.name === 'DoubaoError' && typeof known.message === 'string' ? known.message : '豆包生成失败，请检查账号登录状态、额度或创作要求。' } }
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
    const ai = loaded as { generateDoubaoText?: AiFunction; generateDoubaoImages?: AiFunction; generateDoubaoMusic?: AiFunction; readDoubaoArticle?: AiFunction; deleteDoubaoConversation?: ConversationDeleteFunction; readChatGPTImages?: ChatGPTImagesFunction; deleteChatGPTConversation?: ConversationDeleteFunction }
    this.wordParser = (loaded as { parseWordDocument?: (input: { bytes: Uint8Array }) => unknown }).parseWordDocument
    this.conversationDeleter = ai.deleteDoubaoConversation
    this.chatGPTImagesReader = ai.readChatGPTImages
    this.chatGPTConversationDeleter = ai.deleteChatGPTConversation
    this.generators = { text: ai.generateDoubaoText, image: ai.generateDoubaoImages, music: ai.generateDoubaoMusic, article: ai.readDoubaoArticle }
    const entry = loaded as { apiVersion?: string; packageVersion?: string; createMediaPlatform?: (config: MediaPlatformConfig) => MediaPlatformService }
    if (entry.apiVersion !== input.apiVersion || entry.packageVersion !== input.version || typeof entry.createMediaPlatform !== 'function') throw new Error('模块版本不一致')
    this.service = entry.createMediaPlatform({
      state: { mode: 'file', directory: input.stateDirectory, encryptionKey: new Uint8Array(input.encryptionKey) },
      onEvent: (event: TaskEvent) => { process.send?.({ type: 'event', event }) }
    })
    for (const operation of operations) if (typeof this.service[operation] !== 'function') throw new Error('模块接口不完整')
    return { ok: true, data: { apiVersion: entry.apiVersion, packageVersion: entry.packageVersion } }
  }
}

const worker = new MediaPublishWorker()
process.on('message', value => { void worker.receive(value) })
process.on('disconnect', () => { process.exit(0) })

