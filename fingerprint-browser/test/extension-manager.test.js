const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { ExtensionManager } = require('../extension-manager')
const { importExtension } = require('../extension-files')

async function fixture () {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qijie-extension-test-'))
  const source = path.join(directory, 'source')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: '插件测试', version: '1.0', permissions: ['storage'], action: { default_popup: 'popup.html' } }))
  await fs.writeFile(path.join(source, 'popup.html'), '<html lang="zh-CN">插件测试</html>')
  const recycled = []
  const manager = new ExtensionManager(path.join(directory, 'extensions'), async target => {
    const destination = path.join(directory, `recycled-${recycled.length}`)
    await fs.rename(target, destination)
    recycled.push(destination)
  })
  await manager.initialize()
  return { directory, source, manager, recycled }
}

function sessionFixture (reject = false) {
  const loaded = new Map()
  let calls = 0
  return { loaded, get calls () { return calls }, extensions: {
    async loadExtension (directory) {
      calls++
      if (reject) throw new Error('测试加载失败')
      const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'))
      const extension = { id: path.basename(directory), url: `chrome-extension://${path.basename(directory)}/`, manifest }
      loaded.set(extension.id, extension)
      return extension
    },
    removeExtension (id) { loaded.delete(id) }
  } }
}

test('安装副本、会话加载去重、启停持久化、重启恢复和删除回收', async () => {
  const { source, manager, recycled } = await fixture()
  const first = sessionFixture()
  const second = sessionFixture()
  await manager.attachSession(first)
  await manager.install(source, async () => true)
  const record = manager.list()[0]
  assert.equal(record.status, '已启用')
  await Promise.all([manager.attachSession(first), manager.attachSession(second), manager.attachSession(second)])
  assert.equal(first.calls, 1)
  assert.equal(second.calls, 1)
  assert.equal(manager.list()[0].loadedSessions, 2)
  assert.match(manager.pageUrl(first, record.id, 'popup'), /^chrome-extension:/)
  await manager.setEnabled(record.id, false)
  assert.equal(first.loaded.size, 0)
  assert.equal(second.loaded.size, 0)
  assert.equal(manager.list()[0].status, '已停用')
  const restored = new ExtensionManager(manager.directory, manager.trashItem)
  await restored.initialize()
  assert.equal(restored.list()[0].enabled, false)
  await restored.attachSession(first)
  await restored.setEnabled(record.id, true)
  assert.equal(first.loaded.size, 1)
  await restored.detachSession(first)
  assert.equal(first.loaded.size, 0)
  await restored.attachSession(second)
  await restored.remove(record.id)
  assert.equal(restored.list().length, 0)
  assert.equal(second.loaded.size, 0)
  assert.equal(recycled.length, 1)
  await fs.access(path.join(source, 'manifest.json'))
  await fs.access(path.join(recycled[0], 'manifest.json'))
})

test('取消与重复安装回收副本，保留原始文件和已安装插件', async () => {
  const { source, manager, recycled } = await fixture()
  assert.equal((await manager.install(source, async () => false)).canceled, true)
  assert.equal(manager.list().length, 0)
  await manager.install(source, async () => true)
  await assert.rejects(manager.install(source, async () => true), /已安装/)
  assert.equal(recycled.length, 2)
  assert.equal(manager.list().length, 1)
  await fs.access(path.join(source, 'manifest.json'))
})

test('加载失败显示中文状态，停用清除失败信息，删除失败可重试恢复', async () => {
  const { source, manager } = await fixture()
  await manager.attachSession(sessionFixture(true))
  await manager.install(source, async () => true)
  const id = manager.list()[0].id
  assert.equal(manager.list()[0].status, '加载失败')
  await manager.setEnabled(id, false)
  assert.equal(manager.list()[0].error, '')
  const trash = manager.trashItem
  manager.trashItem = async () => { throw new Error('测试占用') }
  await assert.rejects(manager.remove(id), /删除尚未完成/)
  assert.equal(manager.list()[0].pendingDelete, true)
  const restored = new ExtensionManager(manager.directory, trash)
  await restored.initialize()
  assert.equal(restored.list().length, 0)
})

test('安装清单损坏与路径越界时阻止启动，不覆盖原配置', async () => {
  const { manager } = await fixture()
  const state = JSON.stringify({ format: 1, extensions: [{ id: 'a'.repeat(36), name: '错误目录', permissions: [], root: '../../', enabled: true }] })
  await fs.writeFile(manager.file, state)
  await assert.rejects(new ExtensionManager(manager.directory, manager.trashItem).initialize(), /插件配置读取失败/)
  assert.equal(await fs.readFile(manager.file, 'utf8'), state)
})

function zip (name, content) {
  const payload = Buffer.from(content)
  const filename = Buffer.from(name)
  let crc = 0xffffffff
  for (const byte of payload) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }
  crc = (crc ^ 0xffffffff) >>> 0
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(payload.length, 18)
  local.writeUInt32LE(payload.length, 22)
  local.writeUInt16LE(filename.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(payload.length, 20)
  central.writeUInt32LE(payload.length, 24)
  central.writeUInt16LE(filename.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + filename.length, 12)
  end.writeUInt32LE(local.length + filename.length + payload.length, 16)
  return Buffer.concat([local, filename, payload, central, filename, end])
}

test('ZIP 正常导入、单层目录识别、路径穿越与损坏文件阻断', async () => {
  const { directory } = await fixture()
  const manifest = JSON.stringify({ manifest_version: 3, name: '压缩包测试', version: '1.0' })
  for (const [index, name] of ['manifest.json', 'plugin/manifest.json', '../escape.json', 'C:/escape.json'].entries()) {
    const archive = path.join(directory, `${index}.zip`)
    const target = path.join(directory, `extract-${index}`)
    await fs.mkdir(target)
    await fs.writeFile(archive, zip(name, manifest))
    if (index < 2) assert.equal((await importExtension(archive, target)).manifest.name, '压缩包测试')
    else await assert.rejects(importExtension(archive, target), /不安全/)
  }
  const broken = path.join(directory, 'broken.zip')
  await fs.writeFile(broken, '损坏文件')
  await assert.rejects(importExtension(broken, path.join(directory, 'broken')), /不完整/)
})
