import type { ChildProcess } from 'node:child_process'
import type { MediaPlatformService, PublishVerificationRequest, PublishVerificationResult, Reply, TaskEvent } from '../../types/media-platform-api'

const { fork }: typeof import('node:child_process') = require('node:child_process')
const crypto: typeof import('node:crypto') = require('node:crypto')
const path: typeof import('node:path') = require('node:path')
const fs: typeof import('node:fs') = require('node:fs')

interface NodeManifest {
  format: 'media-platform-node-release/1'
  version: string
  apiVersion: 'media-platform-api/1'
  runtime: { kind: 'node'; minVersion: string }
  entry: { file: string; sha256: string; bytes: number }
}
interface NodeRelease { directory: string; manifest: NodeManifest }
type CoreOperation = 'getCapabilities' | 'submitPublish' | 'queryPublishOptions' | 'getPlatformIdentity' | 'getPublishState' | 'cancelPublish' | 'resumePublish' | 'checkPublishStatus'
interface PendingCall { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; onAiEvent?: (event: unknown) => void }

class MediaNodeRuntime {
  private readonly verifications = new Map<string, { controller: AbortController; completion: Promise<void> }>()
  private verificationModule?: { sha256: string; execute: (input: { request: PublishVerificationRequest; signal: AbortSignal }) => Promise<PublishVerificationResult> }
  private readonly stateDirectory: string
  private readonly encryptionKey: Uint8Array
  private readonly onEvent: (event: TaskEvent) => void | Promise<void>
  private readonly pending = new Map<string, PendingCall>()
  private readonly subscriptions = new Set<string>()
  private readonly activeJobs = new Map<string, number>()
  private readonly sequences = new Map<string, { sequence: number; active: boolean }>()
  private child?: ChildProcess
  private release?: NodeRelease
  private candidate?: NodeRelease
  private switching?: Promise<void>
  private stopping = false
  private initialized = false

  private readonly onInteractionAvailable?: (key:string) => void
  constructor(input: { stateDirectory: string; encryptionKey: Uint8Array; onEvent: (event: TaskEvent) => void | Promise<void>; onInteractionAvailable?: (key:string) => void }) {
    this.onInteractionAvailable = input.onInteractionAvailable
    this.stateDirectory = input.stateDirectory
    this.encryptionKey = new Uint8Array(input.encryptionKey)
    this.onEvent = input.onEvent
  }

  get available(): boolean { return this.initialized && Boolean(this.child?.connected) }
  get current(): NodeManifest | undefined { return this.available ? structuredClone(this.release?.manifest) : undefined }

  async useRelease(input: NodeRelease): Promise<void> {
    if (this.stopping) throw new Error('发布执行层正在退出。')
    if (this.release?.manifest.entry.sha256 === input.manifest.entry.sha256 && this.available) return
    this.candidate = input
    if (!this.activeJobs.size && !this.subscriptions.size && !this.pending.size && !this.verifications.size) await this.activate()
  }

  async call<K extends CoreOperation>(input: { operation: K; payload: Parameters<MediaPlatformService[K]>[0] }): Promise<Awaited<ReturnType<MediaPlatformService[K]>>> {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('平台发布能力尚未就绪，请检查客户端能力版本。')
    const result = await this.rpc(input)
    if (input.operation === 'submitPublish') {
      const admission = result as Awaited<ReturnType<MediaPlatformService['submitPublish']>>
      if (admission.ok) for (const entry of admission.data.accepted) {
        const known = this.sequences.get(entry.jobId)
        if (!known || known.active) this.activeJobs.set(entry.jobId, known?.sequence ?? 0)
      }
    }
    this.activateWhenIdle()
    return result as Awaited<ReturnType<MediaPlatformService[K]>>
  }

  async dispose(input: { mode: 'drain' | 'cancel' }): Promise<void> {
    this.stopping = true
    if (this.switching) await this.switching.catch(() => {})
    try {
      if (this.available) await this.rpc({ operation: 'dispose', payload: input, timeoutMs: input.mode === 'drain' ? 1800000 : 20000 })
    } finally {
      for (const item of this.verifications.values()) item.controller.abort()
      await Promise.allSettled([...this.verifications.values()].map(item => item.completion))
      const child = this.child
      child?.kill()
      if (child) this.disconnected(child)
      this.child = undefined
      this.initialized = false
      this.encryptionKey.fill(0)
    }
  }

  async generateAi(payload: { platform?: 'doubao' | 'chatgpt'; kind: string; cookie: string; prompt: string; stream?: boolean; artifactId?: string; userAgent?: string }, onAiEvent?: (event: unknown) => void): Promise<unknown> {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('创作能力尚未就绪。')
    try { return await this.rpc({ operation: 'generateAi', payload, timeoutMs: 620000, onAiEvent }) }
    finally { this.activateWhenIdle() }
  }

  async parseWord(payload: { bytes: Uint8Array }): Promise<unknown> {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('文档解析能力尚未就绪。')
    try { return await this.rpc({ operation: 'parseWord', payload }) }
    finally { this.activateWhenIdle() }
  }

  async deleteDoubaoConversation(payload: { cookie: string; conversationId: string }): Promise<unknown> {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('会话删除能力尚未就绪。')
    try { return await this.rpc({ operation: 'deleteDoubaoConversation', payload }) }
    finally { this.activateWhenIdle() }
  }

  async deleteChatGPTConversation(payload: { cookie: string; conversationId: string; userAgent?: string }): Promise<unknown> {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('ChatGPT 会话删除能力尚未就绪。')
    try { return await this.rpc({ operation: 'deleteChatGPTConversation', payload }) }
    finally { this.activateWhenIdle() }
  }

  private activate(): Promise<void> {
    if (this.switching) return this.switching
    const candidate = this.candidate
    if (!candidate) return Promise.resolve()
    const operation = (async () => {
      if (this.available) await this.rpc({ operation: 'dispose', payload: { mode: 'drain' }, timeoutMs: 30000 })
      const old = this.child
      if (old && old.exitCode === null && old.signalCode === null) {
        await new Promise<void>(resolve => {
          old.once('exit', () => resolve())
          if (!old.connected) old.kill()
        })
      }
      this.initialized = false
      const child = fork(path.join(__dirname, 'media-publish-worker.js'), [], {
        execPath: process.execPath, execArgv: [], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true
      })
      this.child = child
      child.on('message', value => this.receive(value, child, candidate))
      child.on('error', () => this.disconnected(child))
      child.on('exit', () => this.disconnected(child))
      const initialized = await this.rpc({ operation: 'initialize', payload: {
        ...candidate, ...candidate.manifest, stateDirectory: this.stateDirectory, encryptionKey: this.encryptionKey,
        browserVerification: Boolean(process.versions.electron && (process as NodeJS.Process & { type?: string }).type === 'browser')
      } }) as Reply<unknown>
      if (!initialized.ok) { child.kill(); throw new Error(initialized.error.message) }
      this.release = candidate
      if (this.candidate === candidate) this.candidate = undefined
      this.initialized = true
    })()
    this.switching = operation.finally(() => { this.switching = undefined })
    return this.switching
  }

  private receive(value: unknown, child = this.child, release = this.release): void {
    if (!child || child !== this.child) return
    if (!value || typeof value !== 'object') return
    if ('type' in value && value.type === 'verification-cancel' && 'id' in value && typeof value.id === 'string') { this.verifications.get(value.id)?.controller.abort(); return }
    if ('type' in value && value.type === 'verification-request' && 'request' in value) {
      void this.verify(value.request, child, release)
      return
    }
    const message = value as { type?: string; id?: string; result?: unknown; event?: TaskEvent }
    if (message.type === 'interaction-available' && 'streamKey' in value && typeof value.streamKey === 'string') { this.onInteractionAvailable?.(value.streamKey); return }
    if (message.type === 'ai-event' && typeof message.id === 'string') { this.pending.get(message.id)?.onAiEvent?.(message.event); return }
    if (message.type === 'reply' && typeof message.id === 'string') {
      const call = this.pending.get(message.id)
      if (!call) return
      clearTimeout(call.timer)
      this.pending.delete(message.id)
      call.resolve(message.result)
      return
    }
    const event = message.event
    if (message.type !== 'event' || !event || typeof event.jobId !== 'string' || !Number.isSafeInteger(event.sequence) || !event.snapshot) return
    const previous = this.sequences.get(event.jobId)
    if (previous && event.sequence <= previous.sequence) return
    const active = ['queued', 'running', 'waiting-user', 'reconciling'].includes(event.snapshot.state)
    this.sequences.set(event.jobId, { sequence: event.sequence, active })
    if (active) this.activeJobs.set(event.jobId, event.sequence)
    else this.activeJobs.delete(event.jobId)
    void Promise.resolve().then(() => this.onEvent(structuredClone(event))).catch(() => {})
    this.activateWhenIdle()
  }

  private rpc(input: { operation: string; payload: unknown; timeoutMs?: number; onAiEvent?: (event: unknown) => void }): Promise<unknown> {
    const child = this.child
    if (!child?.connected) return Promise.reject(new Error('发布执行进程已断开，请先核对任务状态。'))
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('发布执行进程响应超时，请先核对任务状态。'))
      }, input.timeoutMs ?? 60000)
      this.pending.set(id, { resolve, reject, timer, onAiEvent: input.onAiEvent })
      child.send({ id, operation: input.operation, payload: input.payload }, error => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('发布指令发送未完成，请先核对任务状态。'))
      })
    })
  }

  private disconnected(child: ChildProcess): void {
    if (this.child !== child) return
    this.initialized = false
    if (!this.stopping && !this.switching && this.release) this.candidate = this.release
    this.activeJobs.clear()
    this.subscriptions.clear()
    for (const item of this.verifications.values()) item.controller.abort()
    for (const call of this.pending.values()) {
      clearTimeout(call.timer)
      call.reject(new Error('发布执行进程已退出，请先核对任务状态。'))
    }
    this.pending.clear()
  }

  async interaction(payload: unknown): Promise<unknown> {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    const result = await this.rpc({ operation: 'interaction', payload }) as { ok?: boolean; data?: { subscriptionId?: string; state?: string } }
    const request = payload as { method?: string }
    if (result.ok && result.data?.subscriptionId) {
      if (result.data.state === 'stopped') this.subscriptions.delete(result.data.subscriptionId)
      else if (request.method === 'startSubscription' || request.method === 'getSubscriptionState') this.subscriptions.add(result.data.subscriptionId)
    }
    this.activateWhenIdle()
    return result
  }

  private activateWhenIdle(): void {
    if (!this.stopping && this.candidate && !this.switching && !this.activeJobs.size && !this.subscriptions.size && !this.pending.size && !this.verifications.size) void this.activate().catch(() => {})
  }

  private async verify(value: unknown, child: ChildProcess, release?: NodeRelease): Promise<void> {
    const request = value as PublishVerificationRequest | undefined
    if (!request || typeof request.requestId !== 'string') return
    if (this.verifications.has(request.requestId)) return
    const reply = (result: Reply<PublishVerificationResult>) => {
      if (child === this.child && child.connected) {
        try { child.send({ type: 'verification-reply', id: request.requestId, result }, () => {}) } catch { /* 子进程退出后不再投递验证结果。 */ }
      }
    }
    if (this.stopping || !release || !this.activeJobs.has(request.jobId) || typeof request.taskId !== 'string' || this.verifications.size) {
      reply({ ok: false, error: { code: 'USER_ACTION_REQUIRED', message: '自动验证当前不可用，请在账号环境中继续验证。', retryable: false } }); return
    }
    const controller = new AbortController()
    const completion = Promise.resolve().then(async () => {
      try {
        if (JSON.stringify(request).length > 8 * 1024 * 1024) throw new Error('验证参数过大')
        const manifest = release.manifest, file = path.resolve(release.directory, manifest.entry.file)
        if (!/^[a-zA-Z0-9._-]+\.cjs$/.test(manifest.entry.file) || path.dirname(file) !== path.resolve(release.directory) || !Number.isSafeInteger(manifest.entry.bytes) || manifest.entry.bytes > 16 * 1024 * 1024 || fs.statSync(file).size !== manifest.entry.bytes) throw new Error('入口无效')
        const bytes = fs.readFileSync(file)
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== manifest.entry.sha256) throw new Error('摘要不一致')
        if (this.verificationModule?.sha256 !== manifest.entry.sha256) {
          delete require.cache[require.resolve(file)]
          const loaded = require(file) as { apiVersion?: string; packageVersion?: string; verifyBrowserPublication?: (input: { request: PublishVerificationRequest; signal: AbortSignal }) => Promise<PublishVerificationResult> }
          if (loaded.apiVersion !== manifest.apiVersion || loaded.packageVersion !== manifest.version || typeof loaded.verifyBrowserPublication !== 'function') throw new Error('模块不支持验证')
          this.verificationModule = { sha256: manifest.entry.sha256, execute: loaded.verifyBrowserPublication }
        }
        controller.signal.throwIfAborted()
        const verifier = this.verificationModule
        if (!verifier) throw new Error('模块不支持验证')
        const data = await verifier.execute({ request, signal: controller.signal })
        controller.signal.throwIfAborted()
        reply({ ok: true, data })
      } catch { reply({ ok: false, error: { code: 'USER_ACTION_REQUIRED', message: '自动发布验证未完成，请在账号环境中继续验证。', retryable: false } }) }
    }).finally(() => { this.verifications.delete(request.requestId); this.activateWhenIdle() })
    this.verifications.set(request.requestId, { controller, completion })
    await completion
  }
}

module.exports = { MediaNodeRuntime }
