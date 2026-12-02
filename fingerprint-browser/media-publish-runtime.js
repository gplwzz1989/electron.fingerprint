// 由 scripts/build-media-publish.ts 从 TypeScript 源码生成。



const { fork }                                      = require('node:child_process')
const crypto                               = require('node:crypto')
const path                             = require('node:path')
const fs                           = require('node:fs')












class MediaNodeRuntime {
                   verifications = new Map                                                                    ()
          verificationModule
                   stateDirectory
                   encryptionKey
                   onEvent
                   pending = new Map                     ()
                   subscriptions = new Set        ()
                   activeJobs = new Map                ()
                   sequences = new Map                                               ()
          child
          release
          candidate
          switching
          stopping = false
          initialized = false

                   onInteractionAvailable
  constructor(input                                                                                                                                                           ) {
    this.onInteractionAvailable = input.onInteractionAvailable
    this.stateDirectory = input.stateDirectory
    this.encryptionKey = new Uint8Array(input.encryptionKey)
    this.onEvent = input.onEvent
  }

  get available()          { return this.initialized && Boolean(this.child?.connected) }
  get current()                           { return this.available ? structuredClone(this.release?.manifest) : undefined }

  async useRelease(input             )                {
    if (this.stopping) throw new Error('发布执行层正在退出。')
    if (this.release?.manifest.entry.sha256 === input.manifest.entry.sha256 && this.available) return
    this.candidate = input
    if (!this.activeJobs.size && !this.subscriptions.size && !this.pending.size && !this.verifications.size) await this.activate()
  }

  async call                         (input                                                                   )                                                        {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('平台发布能力尚未就绪，请检查客户端能力版本。')
    const result = await this.rpc(input)
    if (input.operation === 'submitPublish') {
      const admission = result
      if (admission.ok) for (const entry of admission.data.accepted) {
        const known = this.sequences.get(entry.jobId)
        if (!known || known.active) this.activeJobs.set(entry.jobId, known?.sequence ?? 0)
      }
    }
    this.activateWhenIdle()
    return result
  }

  async dispose(input                              )                {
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

  async generateAi(payload                                                                                                                                              , onAiEvent                           )                   {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('创作能力尚未就绪。')
    try { return await this.rpc({ operation: 'generateAi', payload, timeoutMs: 620000, onAiEvent }) }
    finally { this.activateWhenIdle() }
  }

  async parseWord(payload                       )                   {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('文档解析能力尚未就绪。')
    try { return await this.rpc({ operation: 'parseWord', payload }) }
    finally { this.activateWhenIdle() }
  }

  async deleteDoubaoConversation(payload                                            )                   {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('会话删除能力尚未就绪。')
    try { return await this.rpc({ operation: 'deleteDoubaoConversation', payload }) }
    finally { this.activateWhenIdle() }
  }

  async deleteChatGPTConversation(payload                                                                )                   {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    if (!this.available || this.stopping) throw new Error('ChatGPT 会话删除能力尚未就绪。')
    try { return await this.rpc({ operation: 'deleteChatGPTConversation', payload }) }
    finally { this.activateWhenIdle() }
  }

          activate()                {
    if (this.switching) return this.switching
    const candidate = this.candidate
    if (!candidate) return Promise.resolve()
    const operation = (async () => {
      if (this.available) await this.rpc({ operation: 'dispose', payload: { mode: 'drain' }, timeoutMs: 30000 })
      const old = this.child
      if (old && old.exitCode === null && old.signalCode === null) {
        await new Promise      (resolve => {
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
        browserVerification: Boolean(process.versions.electron && (process                                      ).type === 'browser')
      } })
      if (!initialized.ok) { child.kill(); throw new Error(initialized.error.message) }
      this.release = candidate
      if (this.candidate === candidate) this.candidate = undefined
      this.initialized = true
    })()
    this.switching = operation.finally(() => { this.switching = undefined })
    return this.switching
  }

          receive(value         , child = this.child, release = this.release)       {
    if (!child || child !== this.child) return
    if (!value || typeof value !== 'object') return
    if ('type' in value && value.type === 'verification-cancel' && 'id' in value && typeof value.id === 'string') { this.verifications.get(value.id)?.controller.abort(); return }
    if ('type' in value && value.type === 'verification-request' && 'request' in value) {
      void this.verify(value.request, child, release)
      return
    }
    const message = value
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

          rpc(input                                                                                                   )                   {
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

          disconnected(child              )       {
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

  async interaction(payload         )                   {
    if (this.switching) await this.switching
    if (!this.available && this.candidate) await this.activate()
    const result = await this.rpc({ operation: 'interaction', payload })
    const request = payload
    if (result.ok && result.data?.subscriptionId) {
      if (result.data.state === 'stopped') this.subscriptions.delete(result.data.subscriptionId)
      else if (request.method === 'startSubscription' || request.method === 'getSubscriptionState') this.subscriptions.add(result.data.subscriptionId)
    }
    this.activateWhenIdle()
    return result
  }

          activateWhenIdle()       {
    if (!this.stopping && this.candidate && !this.switching && !this.activeJobs.size && !this.subscriptions.size && !this.pending.size && !this.verifications.size) void this.activate().catch(() => {})
  }

          async verify(value         , child              , release              )                {
    const request = value
    if (!request || typeof request.requestId !== 'string') return
    if (this.verifications.has(request.requestId)) return
    const reply = (result                                  ) => {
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
          const loaded = require(file)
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
