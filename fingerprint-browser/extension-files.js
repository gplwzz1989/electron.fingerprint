const fs = require('node:fs/promises')
const path = require('node:path')
const { inflateRawSync } = require('node:zlib')
const { ProfileValidationError } = require('./profile-store')

const MAX_BYTES = 100 * 1024 * 1024
const MAX_FILES = 10000

function safePath (root, name) {
  const parts = name.replace(/\\/g, '/').split('/')
  if (parts.some(part => part === '..' || /[:\x00-\x1f]/.test(part)) || /^[\/\\]/.test(name)) throw new ProfileValidationError('插件包含不安全的文件路径。')
  const target = path.resolve(root, ...parts)
  if (!target.startsWith(root + path.sep)) throw new ProfileValidationError('插件文件路径超出安装目录。')
  return target
}

async function copyDirectory (source, target, budget = { files: 0, bytes: 0 }) {
  budget.files++
  if (budget.files > MAX_FILES) throw new ProfileValidationError('插件文件或目录数量过多。')
  const stat = await fs.lstat(source)
  if (stat.isSymbolicLink()) throw new ProfileValidationError('插件目录不能包含符号链接。')
  if (stat.isDirectory()) {
    await fs.mkdir(target, { recursive: true })
    for (const name of await fs.readdir(source)) await copyDirectory(path.join(source, name), safePath(target, name), budget)
    return
  }
  if (!stat.isFile()) throw new ProfileValidationError('插件包含不支持的文件类型。')
  budget.bytes += stat.size
  if (budget.files > MAX_FILES || budget.bytes > MAX_BYTES) throw new ProfileValidationError('插件文件过多或解压大小超过 100 MB。')
  await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL)
}

function crc32 (buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function extractZip (source, target) {
  if ((await fs.stat(source)).size > MAX_BYTES) throw new ProfileValidationError('插件压缩包不能超过 100 MB。')
  const data = await fs.readFile(source)
  let end = data.length - 22
  const minimum = Math.max(0, end - 65535)
  while (end >= minimum && data.readUInt32LE(end) !== 0x06054b50) end--
  if (end < minimum || end + 22 + data.readUInt16LE(end + 20) !== data.length) throw new ProfileValidationError('插件 ZIP 文件不完整。')
  const count = data.readUInt16LE(end + 10)
  const centralEnd = data.readUInt32LE(end + 16) + data.readUInt32LE(end + 12)
  if (data.readUInt32LE(end + 4) !== 0 || count !== data.readUInt16LE(end + 8) || count > MAX_FILES || centralEnd !== end) throw new ProfileValidationError('插件 ZIP 格式不受支持或文件数量过多。')
  let offset = data.readUInt32LE(end + 16)
  let bytes = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) throw new ProfileValidationError('插件 ZIP 目录损坏。')
    const flags = data.readUInt16LE(offset + 8)
    const method = data.readUInt16LE(offset + 10)
    const size = data.readUInt32LE(offset + 24)
    const compressed = data.readUInt32LE(offset + 20)
    const nameLength = data.readUInt16LE(offset + 28)
    const next = offset + 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32)
    const mode = data.readUInt32LE(offset + 38) >>> 16
    const local = data.readUInt32LE(offset + 42)
    bytes += size
    if (next > end || bytes > MAX_BYTES || (flags & 1) || ![0, 8].includes(method) || (mode & 0xf000) === 0xa000) throw new ProfileValidationError('插件 ZIP 包含加密、链接、过大或不支持的文件。')
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    const destination = safePath(target, name)
    if (local + 30 > offset || data.readUInt32LE(local) !== 0x04034b50) throw new ProfileValidationError('插件 ZIP 文件头损坏。')
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28)
    if (start + compressed > offset) throw new ProfileValidationError('插件 ZIP 文件内容损坏。')
    if (name.endsWith('/')) await fs.mkdir(destination, { recursive: true })
    else {
      const input = data.subarray(start, start + compressed)
      const output = method === 0 ? input : inflateRawSync(input, { maxOutputLength: Math.max(size, 1) })
      if (output.length !== size || crc32(output) !== data.readUInt32LE(offset + 16)) throw new ProfileValidationError('插件 ZIP 文件校验失败。')
      await fs.mkdir(path.dirname(destination), { recursive: true })
      await fs.writeFile(destination, output, { flag: 'wx' })
    }
    offset = next
  }
  if (offset !== centralEnd) throw new ProfileValidationError('插件 ZIP 目录不完整。')
}

async function importExtension (source, destination) {
  const stat = await fs.lstat(source)
  if (stat.isSymbolicLink()) throw new ProfileValidationError('请选择实际的插件目录或 ZIP 文件。')
  if (stat.isDirectory()) await copyDirectory(source, destination)
  else if (stat.isFile() && path.extname(source).toLowerCase() === '.zip') await extractZip(source, destination)
  else throw new ProfileValidationError('请选择插件解压目录或 ZIP 文件。')
  let root = destination
  try { await fs.access(path.join(root, 'manifest.json')) } catch {
    const children = await fs.readdir(root, { withFileTypes: true })
    const directories = children.filter(item => item.isDirectory() && item.name !== '__MACOSX')
    if (directories.length !== 1) throw new ProfileValidationError('找不到 manifest.json，请选择插件根目录或包含插件的 ZIP。')
    root = path.join(root, directories[0].name)
  }
  let manifest
  try {
    const file = path.join(root, 'manifest.json')
    if ((await fs.stat(file)).size > 1024 * 1024) throw new Error()
    manifest = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch { throw new ProfileValidationError('插件清单缺失或格式错误。') }
  if (![2, 3].includes(manifest.manifest_version) || typeof manifest.name !== 'string' || !manifest.name.trim() || typeof manifest.version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(manifest.version)) throw new ProfileValidationError('插件名称、版本或清单版本无效。')
  for (const field of ['permissions', 'host_permissions']) {
    if (manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].some(value => typeof value !== 'string'))) throw new ProfileValidationError('插件权限清单格式无效。')
  }
  for (const field of ['name', 'description']) {
    const match = /^__MSG_(.+)__$/.exec(manifest[field] || '')
    if (!match) continue
    const locale = manifest.default_locale
    if (typeof locale !== 'string' || !/^[\w@-]+$/.test(locale)) throw new ProfileValidationError('插件语言配置无效。')
    try {
      const messages = JSON.parse(await fs.readFile(path.join(root, '_locales', locale, 'messages.json'), 'utf8'))
      manifest[field] = messages[match[1]]?.message || manifest[field]
    } catch { throw new ProfileValidationError('插件语言文件缺失或格式错误。') }
  }
  return { root, manifest }
}

module.exports = { importExtension }
