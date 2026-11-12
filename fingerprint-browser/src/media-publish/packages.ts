const fs: typeof import('node:fs/promises') = require('node:fs/promises')
const path: typeof import('node:path') = require('node:path')
const crypto: typeof import('node:crypto') = require('node:crypto')
const { updateUrl, newerVersion }: { updateUrl: (url: string, channel: string) => string; newerVersion: (next: string, current: string) => boolean } = require('./client-updater')

interface ReleaseManifest {
  format: 'media-platform-node-release/1'
  version: string
  apiVersion: 'media-platform-api/1'
  runtime: { kind: 'node'; minVersion: string }
  entry: { file: string; sha256: string; bytes: number }
}
interface Release { directory: string; manifest: ReleaseManifest }
interface PackageRuntime { useRelease(input: Release): Promise<void>; readonly current?: ReleaseManifest }

class MediaNodePackages {
  private readonly directory: string
  private readonly bundledDirectory: string
  private readonly source: string
  private readonly channel: string
  private readonly runtime: PackageRuntime
  private readonly fetcher: typeof fetch
  private operation?: Promise<void>
  private release?: Release
  state = { status: 'idle', message: '正在读取发布功能包。' }
  static readonly maximumBytes = 16 * 1024 * 1024

  constructor(input: { directory: string; bundledDirectory: string; url: string; channel: string; runtime: PackageRuntime; fetcher?: typeof fetch }) {
    this.directory = input.directory
    this.bundledDirectory = input.bundledDirectory
    this.source = input.url
    this.channel = input.channel
    this.runtime = input.runtime
    this.fetcher = input.fetcher ?? fetch
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true })
    try {
      const pointer: unknown = JSON.parse(await fs.readFile(path.join(this.directory, 'current.json'), 'utf8'))
      if (!pointer || typeof pointer !== 'object' || !('release' in pointer) || typeof pointer.release !== 'string' || !/^\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(pointer.release)) throw new Error()
      const directory = path.join(this.directory, pointer.release)
      const manifest = this.manifest(JSON.parse(await fs.readFile(path.join(directory, 'node-manifest.json'), 'utf8')))
      await this.verify({ directory, manifest })
      await this.runtime.useRelease({ directory, manifest })
      this.release = { directory, manifest }
      this.state = { status: 'local', message: '正在使用已校验的发布功能包。' }
    } catch {
      this.state = { status: 'unavailable', message: '本机发布功能包尚未就绪。' }
    }
    try {
      const manifest = this.manifest(JSON.parse(await fs.readFile(path.join(this.bundledDirectory, 'node-manifest.json'), 'utf8')))
      const sameVersionChanged = Boolean(this.release && manifest.version === this.release.manifest.version && manifest.entry.sha256 !== this.release.manifest.entry.sha256)
      if (!this.release || newerVersion(manifest.version, this.release.manifest.version) || sameVersionChanged) await this.install({ manifest, read: file => fs.readFile(path.join(this.bundledDirectory, file)) })
    } catch {
      // 已校验缓存继续可用，启动检查会尝试独立发布源。
    }
  }

  check(): Promise<void> {
    if (this.operation) return this.operation
    this.operation = this.checkNow().finally(() => { this.operation = undefined })
    return this.operation
  }

  private async checkNow(): Promise<void> {
    if (!this.source) return
    try {
      const source = updateUrl(this.source, this.channel)
      const manifest = this.manifest(JSON.parse((await this.download({ url: source, maximum: 65536 })).toString('utf8')))
      const current = this.release?.manifest
      if (current && !newerVersion(manifest.version, current.version)) {
        if (current.version === manifest.version && current.entry.sha256 !== manifest.entry.sha256) throw new Error('相同版本摘要不同')
        return
      }
      await this.install({ manifest, read: file => this.download({ url: new URL(file, new URL('.', source)).href, maximum: MediaNodePackages.maximumBytes }) })
    } catch {
      this.state = { status: 'error', message: this.release ? '发布功能包更新未完成，已保留校验通过的版本。' : '发布功能包下载失败，请检查发布源配置和网络。' }
    }
  }

  private async install(input: { manifest: ReleaseManifest; read: (file: string) => Promise<Buffer> }): Promise<void> {
    const bytes = await input.read(input.manifest.entry.file)
    if (bytes.length !== input.manifest.entry.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== input.manifest.entry.sha256) throw new Error('发布功能包摘要不一致。')
    const name = input.manifest.version + '-' + input.manifest.entry.sha256.slice(0, 12)
    const directory = path.join(this.directory, name)
    const candidate = path.join(this.directory, '.pending-' + crypto.randomUUID())
    await fs.mkdir(candidate)
    await fs.writeFile(path.join(candidate, input.manifest.entry.file), bytes, { flag: 'wx' })
    await fs.writeFile(path.join(candidate, 'node-manifest.json'), JSON.stringify(input.manifest), 'utf8')
    await this.verify({ directory: candidate, manifest: input.manifest })
    try { await fs.rename(candidate, directory) } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      try { await this.verify({ directory, manifest: input.manifest }) } catch {
        await fs.rename(directory, path.join(this.directory, '.invalid-' + crypto.randomUUID()))
        await fs.rename(candidate, directory)
      }
    }
    const previous = this.release
    try { await this.runtime.useRelease({ directory, manifest: input.manifest }) } catch (error) {
      if (previous) await this.runtime.useRelease(previous)
      throw error
    }
    const temporary = path.join(this.directory, '.current-' + crypto.randomUUID())
    await fs.writeFile(temporary, JSON.stringify({ release: name }), { flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, path.join(this.directory, 'current.json'))
    this.release = { directory, manifest: input.manifest }
    this.state = { status: 'ready', message: '发布功能包已校验并缓存，客户端按任务生命周期启用。' }
  }

  private manifest(value: unknown): ReleaseManifest {
    const data = value as Partial<ReleaseManifest> | null
    if (!data || data.format !== 'media-platform-node-release/1' || data.apiVersion !== 'media-platform-api/1' ||
      typeof data.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(data.version) || data.runtime?.kind !== 'node' || !/^\d+\.\d+\.\d+$/.test(data.runtime.minVersion) ||
      newerVersion(data.runtime.minVersion, process.versions.node) || !data.entry || !/^[a-zA-Z0-9._-]+\.cjs$/.test(data.entry.file) || data.entry.file.startsWith('.') ||
      !/^[a-f0-9]{64}$/.test(data.entry.sha256) || !Number.isSafeInteger(data.entry.bytes) || data.entry.bytes < 1 || data.entry.bytes > MediaNodePackages.maximumBytes) throw new Error('发布功能包清单无效或运行时版本不兼容。')
    return structuredClone(data) as ReleaseManifest
  }

  private async verify(input: Release): Promise<void> {
    const file = path.join(input.directory, input.manifest.entry.file)
    if ((await fs.stat(file)).size !== input.manifest.entry.bytes) throw new Error('发布功能包大小不一致。')
    const bytes = await fs.readFile(file)
    if (bytes.length !== input.manifest.entry.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== input.manifest.entry.sha256) throw new Error('发布功能包校验失败。')
  }

  private async download(input: { url: string; maximum: number }): Promise<Buffer> {
    const response = await this.fetcher(input.url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30000) })
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > input.maximum) throw new Error('发布功能包下载失败。')
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > input.maximum) throw new Error('发布功能包超过大小限制。')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
}

module.exports = { MediaNodePackages }
