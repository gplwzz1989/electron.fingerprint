import type { MediaPlatformService, PublishTaskV1, Reply, TaskEvent } from '../../types/media-platform-api'

const fs: typeof import('node:fs/promises') = require('node:fs/promises')
const path: typeof import('node:path') = require('node:path')
const crypto: typeof import('node:crypto') = require('node:crypto')
interface Runtime {
  interaction(payload: unknown): Promise<unknown>
  parseWord(input: { bytes: Uint8Array }): Promise<unknown>
  readonly available: boolean
  readonly current?: { version: string; apiVersion: string }
  useRelease(input: unknown): Promise<void>
  call<K extends CoreOperation>(input: { operation: K; payload: Parameters<MediaPlatformService[K]>[0] }): Promise<Awaited<ReturnType<MediaPlatformService[K]>>>
  dispose(input: { mode: 'drain' | 'cancel' }): Promise<void>
  generateAi(input: { platform?: 'doubao' | 'chatgpt'; kind: string; cookie: string; prompt: string; stream?: boolean; artifactId?: string; userAgent?: string }, onAiEvent?: (event: unknown) => void): Promise<unknown>
  deleteDoubaoConversation(input: { cookie: string; conversationId: string }): Promise<unknown>
  deleteChatGPTConversation(input: { cookie: string; conversationId: string; userAgent?: string }): Promise<unknown>
}
type CoreOperation = 'getCapabilities' | 'submitPublish' | 'queryPublishOptions' | 'getPlatformIdentity' | 'getPublishState' | 'cancelPublish' | 'resumePublish' | 'checkPublishStatus'
interface Packages { initialize(): Promise<void>; check(): Promise<void>; state: { status: string; message: string } }
interface Protection { encode(value: unknown): unknown; decode(value: unknown): unknown }
interface HomeContents { getURL(): string; isDestroyed(): boolean; send(channel: string, data: unknown): void }
interface Owner { source: string; dispatchId: string; taskId: string; jobId?: string }
interface HostState { format: 'media-publish-host/1'; clientId: string; encryptionKey: string; owners: Owner[] }
interface SubmitInput { protocol: 'client-media/1'; requestId: string; items: Array<{ dispatchId: string; task: PublishTaskV1 }> }

const { MediaNodeRuntime }: { MediaNodeRuntime: new (input: { stateDirectory: string; encryptionKey: Uint8Array; onEvent: (event: TaskEvent) => Promise<void> }) => Runtime } = require('./media-publish-runtime')
const { MediaNodePackages }: { MediaNodePackages: new (input: { directory: string; bundledDirectory: string; url: string; channel: string; runtime: Runtime }) => Packages } = require('./media-publish-packages')

class MediaClientError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

class MediaPublishHost {
  private readonly input: { directory: string; homeUrl: string; bundledDirectory: string; manifestUrl: string; channel: string; protection: Protection; getHome: () => HomeContents | null }
  private state?: HostState
  private runtime?: Runtime
  private packages?: Packages
  private readonly owners = new Map<string, Owner>()
  private readonly trustedLocalFiles = new Set<string>()
  private writes: Promise<void> = Promise.resolve()
  private events: Promise<void> = Promise.resolve()

  constructor(input: MediaPublishHost['input']) { this.input = input }

  allowLocalFile(filePath: string): void {
    if (typeof filePath === 'string' && filePath.trim()) {
      this.trustedLocalFiles.add(path.normalize(filePath).toLowerCase())
    }
  }

  isTrustedLocalFile(filePath: string): boolean {
    if (typeof filePath !== 'string' || !filePath.trim()) return false
    return this.trustedLocalFiles.has(path.normalize(filePath).toLowerCase())
  }

  private isTrustedLocalArticleContent(html: unknown): boolean {
    if (typeof html !== 'string') return false
    for (const match of html.matchAll(/\b(?:src|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? '').replace(/&amp;/g, '&')
      if (!raw || /^(?:https?:|data:|\/\/)/i.test(raw)) continue
      let filePath = raw
      if (raw.startsWith('local-media:')) {
        try {
          const url = new URL(raw)
          filePath = url.searchParams.get('path') || decodeURIComponent(url.pathname)
        } catch { return false }
      }
      if (!this.isTrustedLocalFile(filePath)) return false
    }
    return true
  }

  interaction(payload: unknown): Promise<unknown> { return this.core().interaction(payload) }

  get available(): boolean { return Boolean(this.runtime?.available) }

  parseWord(input: { bytes: Uint8Array }): Promise<unknown> { return this.core().parseWord(input) }

  async generateAi(input: { platform?: 'doubao' | 'chatgpt'; kind: string; cookie: string; prompt: string; stream?: boolean; artifactId?: string; userAgent?: string }, onAiEvent?: (event: unknown) => void): Promise<unknown> {
    return await this.core().generateAi(input, onAiEvent)
  }

  deleteDoubaoConversation(input: { cookie: string; conversationId: string }): Promise<unknown> {
    return this.core().deleteDoubaoConversation(input)
  }

  deleteChatGPTConversation(input: { cookie: string; conversationId: string; userAgent?: string }): Promise<unknown> {
    return this.core().deleteChatGPTConversation(input)
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.input.directory, { recursive: true })
    const file = path.join(this.input.directory, 'host.json')
    let stored: unknown
    try { stored = JSON.parse(await fs.readFile(file, 'utf8')) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new MediaClientError('CLIENT_STATE_INVALID', '发布配置无法读取，请保留本机数据并检查权限。')
    }
    if (stored !== undefined) {
      if (!stored || typeof stored !== 'object' || !('format' in stored) || stored.format !== 'qijie-device-storage-v1') throw new MediaClientError('CLIENT_STATE_INVALID', '发布配置加密格式无效，请保留本机数据。')
      const value = this.input.protection.decode(stored) as Partial<HostState>
      if (value.format !== 'media-publish-host/1' || typeof value.clientId !== 'string' || typeof value.encryptionKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.encryptionKey) || !Array.isArray(value.owners)) throw new MediaClientError('CLIENT_STATE_INVALID', '发布配置校验失败，请保留本机数据。')
      this.state = value as HostState
      for (const owner of value.owners) {
        if (typeof owner.source !== 'string' || typeof owner.taskId !== 'string' || typeof owner.dispatchId !== 'string' || (owner.jobId !== undefined && typeof owner.jobId !== 'string')) throw new MediaClientError('CLIENT_STATE_INVALID', '发布任务归属记录无效，请保留本机数据。')
        this.owners.set(owner.taskId, { ...owner })
      }
    } else {
      this.state = { format: 'media-publish-host/1', clientId: crypto.randomUUID(), encryptionKey: crypto.randomBytes(32).toString('hex'), owners: [] }
      await this.persist()
    }
    const notifications = { onInteractionAvailable: (streamKey:string) => {
      const home = this.input.getHome()
      if (home && !home.isDestroyed() && home.getURL().split('#')[0] === this.input.homeUrl) home.send('media-interaction:available', { streamKey })
    } }
    this.runtime = new MediaNodeRuntime({ ...notifications, stateDirectory: path.join(this.input.directory, 'state'), encryptionKey: Buffer.from(this.state.encryptionKey, 'hex'), onEvent: event => this.receive(event) })
    this.packages = new MediaNodePackages({ directory: path.join(this.input.directory, 'packages'), bundledDirectory: this.input.bundledDirectory, url: this.input.manifestUrl, channel: this.input.channel, runtime: this.runtime })
    await this.packages.initialize()
    void this.packages.check()
  }

  async capabilities(input: Parameters<MediaPlatformService['getCapabilities']>[0]): Promise<unknown> {
    const result = await this.core().call({ operation: 'getCapabilities', payload: input })
    if (!result.ok) return this.reply(result)
    return { ok: true, data: { ...result.data, clientId: this.state?.clientId, clientCapabilities: ['media-publish-video-input-v1', 'media-publish-vertical-cover-v1', 'media-publish-local-file-v1', 'media-publish-article-v1'], runtime: this.runtime?.current, update: this.packages?.state } }
  }

  async submit(input: SubmitInput): Promise<unknown> {
    if (!input || input.protocol !== 'client-media/1' || typeof input.requestId !== 'string' || !Array.isArray(input.items) || !input.items.length || input.items.length > 100) throw new MediaClientError('INVALID_ARGUMENT', '发布指令格式无效。')
    if (Buffer.byteLength(JSON.stringify(input)) > 8 * 1024 * 1024) throw new MediaClientError('INVALID_ARGUMENT', '发布任务参数过大，请减少本批账号数量。')
    const core = this.core()
    for (const item of input.items) {
      if (!item || typeof item.dispatchId !== 'string' || !item.dispatchId || item.dispatchId.length > 128 || typeof item.task?.taskId !== 'string') throw new MediaClientError('INVALID_ARGUMENT', '发布任务缺少有效的执行标识。')
      this.validateSources(item.task)
      const previous = this.owners.get(item.task.taskId)
      if (previous && (previous.source !== this.input.homeUrl || previous.dispatchId !== item.dispatchId)) throw new MediaClientError('PERMISSION_DENIED', '发布任务已关联其他调用来源或执行批次。')
    }
    const added = new Set<string>()
    for (const item of input.items) if (!this.owners.has(item.task.taskId)) {
      this.owners.set(item.task.taskId, { source: this.input.homeUrl, dispatchId: item.dispatchId, taskId: item.task.taskId })
      added.add(item.task.taskId)
    }
    await this.persist()
    const result = await core.call({ operation: 'submitPublish', payload: { protocol: 'media-publish/1', requestId: input.requestId, tasks: input.items.map(item => item.task) } })
    if (result.ok) for (const item of result.data.accepted) {
      const owner = this.owners.get(item.taskId)
      if (owner) owner.jobId = item.jobId
    }
    if (result.ok) for (const item of result.data.rejected) { if (added.has(item.taskId) && !this.owners.get(item.taskId)?.jobId) this.owners.delete(item.taskId) }
    else for (const id of added) if (!this.owners.get(id)?.jobId) this.owners.delete(id)
    await this.persist()
    return this.reply(result)
  }

  async query(input: Parameters<MediaPlatformService['queryPublishOptions']>[0]): Promise<unknown> {
    return this.reply(await this.core().call({ operation: 'queryPublishOptions', payload: input }))
  }

  async read(input: { jobIds?: string[]; taskIds?: string[]; afterSequence?: Record<string, number> }): Promise<unknown> {
    if (!input || (input.taskIds !== undefined && (!Array.isArray(input.taskIds) || input.taskIds.length > 1000 || input.taskIds.some(id => typeof id !== 'string')))) throw new MediaClientError('INVALID_ARGUMENT', '发布任务读取参数无效。')
    const pendingTaskIds: string[] = []
    const resolved: string[] = []
    for (const id of input.taskIds ?? []) {
      const owner = this.owners.get(id)
      if (!owner) { pendingTaskIds.push(id); continue }
      if (owner.source !== this.input.homeUrl) throw new MediaClientError('PERMISSION_DENIED', '此发布任务不属于当前调用来源。')
      if (owner.jobId) resolved.push(owner.jobId)
      else pendingTaskIds.push(id)
    }
    const jobIds = [...new Set([...(input.jobIds ?? []), ...resolved])]
    if (!jobIds.length && input.taskIds?.length) return { ok: true, data: { snapshots: [], events: [], pendingTaskIds } }
    await this.owned(jobIds)
    return this.reply(await this.core().call({ operation: 'getPublishState', payload: { jobIds, afterSequence: input.afterSequence } }))
  }

  async cancel(input: Parameters<MediaPlatformService['cancelPublish']>[0]): Promise<unknown> {
    await this.owned([input?.jobId])
    return this.reply(await this.core().call({ operation: 'cancelPublish', payload: input }))
  }

  async resume(input: Parameters<MediaPlatformService['resumePublish']>[0]): Promise<unknown> {
    await this.owned([input?.jobId])
    return this.reply(await this.core().call({ operation: 'resumePublish', payload: input }))
  }

  async dispose(): Promise<void> {
    await this.runtime?.dispose({ mode: 'cancel' })
    await this.events
    await this.writes
  }

  private core(): Runtime {
    if (!this.runtime) throw new MediaClientError('CAPABILITY_UNAVAILABLE', '发布功能包尚未就绪，请检查能力发布源和客户端配置。')
    return this.runtime
  }

  private validateSources(task: PublishTaskV1): void {
    let assets: Array<{ source: unknown }>;
    if (task.contentType === 'dynamic') {
      if (!Array.isArray(task.content?.images)) throw new MediaClientError('INVALID_ARGUMENT', '发布任务图片格式无效。')
      assets = task.content.images
    } else if (task.contentType === 'video') {
      if (!task.content?.video || !task.content.covers?.primary) throw new MediaClientError('INVALID_ARGUMENT', '发布任务缺少视频或主封面。')
      assets = [task.content.video, task.content.covers.primary, ...(task.content.covers.horizontal ? [task.content.covers.horizontal] : []), ...(task.content.covers.vertical ? [task.content.covers.vertical] : [])]
      if (task.platformKey === 'wechat') {
        const additionalVideos = task.platformOptions?.values?.additionalVideos
        if (additionalVideos !== undefined && !Array.isArray(additionalVideos)) throw new MediaClientError('INVALID_ARGUMENT', '公众号其他视频素材格式无效。')
        for (const item of Array.isArray(additionalVideos) ? additionalVideos : []) {
          const video = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>).video : undefined
          const cover = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>).cover : undefined
          assets.push(video as { source: unknown }, cover as { source: unknown })
        }
      }
    } else if (task.contentType === 'article') {
      if (!task.content?.title || typeof task.content.title !== 'string') throw new MediaClientError('INVALID_ARGUMENT', '文章标题不能为空。')
      if (!task.content?.content || typeof task.content.content !== 'string') throw new MediaClientError('INVALID_ARGUMENT', '文章内容不能为空。')
      assets = Array.isArray(task.content.covers?.images) ? task.content.covers.images : []
    } else throw new MediaClientError('CONTENT_TYPE_UNSUPPORTED', '当前客户端暂不支持此发布类型。')
    if (task.contentType === 'article') {
      const additionalArticles = task.platformOptions?.values?.additionalArticles
      const extraBodies = Array.isArray(additionalArticles) ? additionalArticles.map(article => article && typeof article === 'object' && !Array.isArray(article) ? (article as Record<string, unknown>).content : undefined) : []
      if (![task.content.content, ...extraBodies].every(content => this.isTrustedLocalArticleContent(content))) throw new MediaClientError('ASSET_INVALID', '正文包含未授权的本地素材，请重新选择。')
    }
    for (const asset of assets) {
      const source = asset?.source as { kind?: unknown; url?: unknown; path?: unknown; headers?: unknown } | undefined;
      if (source?.kind === 'bytes' && task.contentType === 'article') {
        continue
      }
      if (source?.kind === 'file') {
        if (typeof source.path !== 'string' || (!this.isTrustedLocalFile(source.path) && task.contentType !== 'article')) {
          throw new MediaClientError('ASSET_INVALID', '本地素材未获当前工作空间授权或路径无效。')
        }
        continue
      }
      let url: URL
      try { url = new URL(source?.kind === 'url' && typeof source.url === 'string' ? source.url : '') } catch { throw new MediaClientError('ASSET_INVALID', '素材地址格式无效。') }
      if (task.contentType !== 'article') {
        if (url.origin !== new URL(this.input.homeUrl).origin || url.username || url.password || source?.headers !== undefined) throw new MediaClientError('ASSET_INVALID', '素材来源未获当前工作空间授权。')
      }
    }
  }

  private async owned(jobIds: string[]): Promise<void> {
    if (!Array.isArray(jobIds) || !jobIds.length || jobIds.length > 1000 || jobIds.some(id => typeof id !== 'string' || !id)) throw new MediaClientError('INVALID_ARGUMENT', '发布任务读取参数无效。')
    const result = await this.core().call({ operation: 'getPublishState', payload: { jobIds } })
    if (!result.ok) throw new MediaClientError(result.error.code, result.error.message)
    for (const snapshot of result.data.snapshots) {
      const owner = this.owners.get(snapshot.taskId)
      if (!owner || owner.source !== this.input.homeUrl || (owner.jobId && owner.jobId !== snapshot.jobId)) throw new MediaClientError('PERMISSION_DENIED', '此发布任务不属于当前调用来源。')
      owner.jobId = snapshot.jobId
    }
    await this.persist()
  }

  private receive(event: TaskEvent): Promise<void> {
    const next = this.events.then(async () => {
      const owner = this.owners.get(event.snapshot.taskId)
      if (!owner || owner.source !== this.input.homeUrl || (owner.jobId && owner.jobId !== event.jobId)) return
      owner.jobId = event.jobId
      await this.persist()
      const home = this.input.getHome()
      if (home && !home.isDestroyed() && home.getURL().split('#')[0] === owner.source) home.send('media-publish:event', this.publicEvent(event))
    })
    this.events = next.catch(() => {})
    return this.events
  }

  private persist(): Promise<void> {
    if (!this.state) return Promise.resolve()
    const state = { ...this.state, owners: [...this.owners.values()].map(owner => ({ ...owner })) }
    const next = this.writes.then(async () => {
      const temporary = path.join(this.input.directory, '.host-' + crypto.randomUUID())
      await fs.writeFile(temporary, JSON.stringify(this.input.protection.encode(state)), { flag: 'wx', mode: 0o600 })
      await fs.rename(temporary, path.join(this.input.directory, 'host.json'))
    })
    this.writes = next.catch(() => {})
    return next
  }

  private reply<T>(result: Reply<T>): unknown {
    return result.ok ? result : { ok: false, error: result.error.message, code: result.error.code, retryable: result.error.retryable, details: result.error.details }
  }

  private publicEvent(event: TaskEvent): TaskEvent {
    const value = event.snapshot, receipt = value.receipt, error = value.error, challenge = value.challenge
    return {
      eventId: event.eventId, jobId: event.jobId, sequence: event.sequence, occurredAt: event.occurredAt,
      snapshot: {
        taskId: value.taskId, jobId: value.jobId, state: value.state, stage: value.stage, progress: value.progress,
        ...(value.mediaProgress ? { mediaProgress: { mediaId: value.mediaProgress.mediaId, phase: value.mediaProgress.phase, completedBytes: value.mediaProgress.completedBytes, totalBytes: value.mediaProgress.totalBytes, completedParts: value.mediaProgress.completedParts, totalParts: value.mediaProgress.totalParts } } : {}),
        message: value.message, sequence: value.sequence, updatedAt: value.updatedAt,
        runtime: { apiVersion: value.runtime.apiVersion, packageVersion: value.runtime.packageVersion },
        receipt: receipt ? {
          submission: receipt.submission, auditStatus: receipt.auditStatus, contentId: receipt.contentId, url: receipt.url, completion: receipt.completion, platformCode: receipt.platformCode,
          ...(receipt.processingStatus ? { processingStatus: receipt.processingStatus } : {}),
          references: receipt.references?.map(item => ({ kind: item.kind, id: item.id, idType: item.idType })), warnings: receipt.warnings?.map(item => ({ code: item.code, message: item.message, field: item.field }))
        } : undefined,
        error: error ? { code: error.code, message: error.message, retryable: error.retryable, details: error.details ? { field: error.details.field, capability: error.details.capability } : undefined } : undefined,
        challenge: challenge ? { challengeId: challenge.challengeId, kind: challenge.kind, message: challenge.message, expiresAt: challenge.expiresAt, presentation: challenge.presentation ? { qrCodeImage: challenge.presentation.qrCodeImage, url: challenge.presentation.url, inputLabel: challenge.presentation.inputLabel } : undefined } : undefined
      }
    }
  }
}

module.exports = { MediaPublishHost, MediaClientError }
