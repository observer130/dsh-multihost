/**
 * 合成远端 Session 的目录、摘要/投影同步与 onAccept 时序。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

async function createBinding(options) {
  const { createRemoteBinding } = await loadClientModule()
  return createRemoteBinding({
    ctx: { extend: (values) => ({ ...values }), get: () => null },
    hostId: 'h_test',
    hostName: 'test',
    sessionId: 's_test',
    records: [],
    hasMore: false,
    ...options,
  })
}

test('workingDirectory / executionWorkingDirectory 接受空字符串，与官方判定一致', async () => {
  const binding = await createBinding({
    summary: { cwd: '' },
    values: { workingDirectory: '', workingDirectoryHost: { id: 'exec-1', cwd: '' } },
  })
  try {
    assert.equal(binding.session.workingDirectory(), '')
    assert.equal(binding.session.executionWorkingDirectory(), '')
    assert.equal(binding.session.getSnapshot().cwd, '')
  } finally {
    binding.dispose()
  }

  const fallback = await createBinding({
    summary: { cwd: '/work/a' },
    values: { workingDirectoryHost: null },
  })
  try {
    assert.equal(fallback.session.workingDirectory(), '/work/a')
    assert.equal(fallback.session.executionWorkingDirectory(), '/work/a')
  } finally {
    fallback.dispose()
  }
})

test('/state 摘要同步会更新 cwd 与行级投影', async () => {
  const binding = await createBinding({
    summary: { title: '旧', cwd: '/old', running: false, blank: false },
    values: { agentPreset: 'old' },
  })
  try {
    binding.updateSummary({
      cwd: '/new',
      projectionValues: { agentPreset: 'ptc', sessionWorktree: { branch: 'feat/x' } },
    })
    assert.equal(binding.summary.cwd, '/new')
    assert.equal(binding.session.getSnapshot().cwd, '/new')
    assert.equal(binding.session.workingDirectory(), '/new')
    assert.equal(binding.projectionValues().agentPreset, 'ptc')
    assert.deepEqual(binding.projectionValues().sessionWorktree, { branch: 'feat/x' })
    // 缺键的摘要更新不能抹掉已有投影。
    binding.updateSummary({ projectionValues: { agentPreset: 'ptc' } })
    assert.deepEqual(binding.projectionValues().sessionWorktree, { branch: 'feat/x' })
  } finally {
    binding.dispose()
  }
})

test('Inbox 行出现时同步触发 onAccept，回显仍延迟一帧退役', async () => {
  const binding = await createBinding({
    summary: { running: true, blank: false },
    values: { inbox: { 'next-turn': [], 'next-step': [] } },
  })
  let accepted = 0
  let retired = 0
  try {
    const submission = binding.session.beginSubmission({
      mode: 'queue',
      text: '排队中',
      attachments: [],
      onAccept: () => { accepted += 1 },
      onRetire: () => { retired += 1 },
    })
    assert.equal(accepted, 0)
    binding.hydrate({
      records: [],
      values: {
        inbox: {
          'next-turn': [{ content: [], source: { kind: 'user', rpcId: submission.requestId } }],
          'next-step': [],
        },
      },
    })
    assert.equal(accepted, 1, '收到 Inbox 行就应同步回调 onAccept')
    assert.equal(binding.session.getSnapshot().pendingSubmissions.length, 1, '回显仍要延迟一帧退役')
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(accepted, 1, 'onAccept 只调用一次')
    assert.equal(retired, 1)
    assert.equal(binding.session.getSnapshot().pendingSubmissions.length, 0)
  } finally {
    binding.dispose()
  }
})
