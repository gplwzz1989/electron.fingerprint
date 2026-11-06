const test = require('node:test')
const assert = require('node:assert/strict')
const { MediaPublishHost } = require('../media-publish-host')

test('服务端已组装但尚未交给包的任务返回待提交，跨来源任务仍拒绝读取', async () => {
  const host = new MediaPublishHost({ homeUrl: 'https://workspace.example/', getHome: () => null })
  const reply = await host.read({ taskIds: ['prepared-task'] })
  assert.deepEqual(reply, { ok: true, data: { snapshots: [], events: [], pendingTaskIds: ['prepared-task'] } })
  // 仅测试归属登记，不启动 Node 进程或发起任何网络请求。
  host.owners.set('foreign-task', { source: 'https://foreign.example/', dispatchId: 'test-dispatch', taskId: 'foreign-task' })
  await assert.rejects(host.read({ taskIds: ['foreign-task'] }), error => error.code === 'PERMISSION_DENIED')
})
