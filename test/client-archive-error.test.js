import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

test('asWorkspaceArchiveError 按官方错误类还原远端批量归档拒绝', async () => {
  const { asWorkspaceArchiveError } = await loadClientModule()

  // 远端业务拒绝：remoteCode + details → 官方 WorkspaceArchiveError 形状
  // （官方 uiWorkspace 据此显示「有 N 个会话正在执行任务，请先停止后重试」）。
  const forwarded = Object.assign(new Error('2 个会话正在执行任务'), {
    code: 'remote-error',
    remoteCode: 'workspace/sessions-active',
    details: { workspaceId: 'ws-a', sessions: ['s1', 's2'] },
  })
  const restored = asWorkspaceArchiveError(forwarded)
  assert.equal(restored.name, 'WorkspaceArchiveError')
  assert.equal(restored.message, '2 个会话正在执行任务')
  assert.deepEqual(restored.rpcError, {
    code: 'workspace/sessions-active',
    message: '2 个会话正在执行任务',
    details: { workspaceId: 'ws-a', sessions: ['s1', 's2'] },
  })

  // 没有 details 的业务错误：rpcError 不补 details 字段。
  const noDetails = asWorkspaceArchiveError(
    Object.assign(new Error('拒绝'), { remoteCode: 'workspace/invalid-path' }),
  )
  assert.equal(noDetails.name, 'WorkspaceArchiveError')
  assert.deepEqual(noDetails.rpcError, { code: 'workspace/invalid-path', message: '拒绝' })

  // gateway/* 是协议/连接层错误，不是远端业务拒绝：保持原样让官方走通用失败文案。
  const gateway = Object.assign(new Error('timeout'), { code: 'timeout', remoteCode: 'gateway/cancelled' })
  assert.equal(asWorkspaceArchiveError(gateway), gateway)

  // 没有 remoteCode 的普通本地错误不动。
  const local = new Error('boom')
  assert.equal(asWorkspaceArchiveError(local), local)
  assert.equal(asWorkspaceArchiveError(null), null)

  // 已经是官方错误类：幂等。
  const already = Object.assign(new Error('x'), {
    name: 'WorkspaceArchiveError',
    rpcError: { code: 'c', message: 'm' },
  })
  assert.equal(asWorkspaceArchiveError(already), already)
})
