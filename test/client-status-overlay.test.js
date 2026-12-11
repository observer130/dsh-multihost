import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

const reading = (sessionId, overrides = {}) => ({
  sessionId,
  completedTurn: 2,
  failed: false,
  readTurn: 0,
  manualUnread: false,
  ...overrides,
})

test('remotePendingKindOf: 计划待审优先，提问其次', async () => {
  const { remotePendingKindOf } = await loadClientModule()
  assert.equal(remotePendingKindOf({ plan: { pending: true, active: true } }), 'plan-review')
  assert.equal(remotePendingKindOf({ plan: { pending: true, active: false } }), null)
  assert.equal(remotePendingKindOf({ plan: { pending: false, active: true } }), null)
  assert.equal(
    remotePendingKindOf({
      userQuestions: {
        active: [{ state: 'open', questions: [{ intent: { kind: 'plan-review' }, detail: '# plan' }] }],
      },
    }),
    'plan-review',
  )
  assert.equal(
    remotePendingKindOf({
      userQuestions: { active: [{ state: 'open', questions: [{ id: 'q1', question: '?' }] }] },
    }),
    'question',
  )
})

test('remotePendingKindOf: 已关闭行不算 pending，支持对象形态的 active', async () => {
  const { remotePendingKindOf } = await loadClientModule()
  assert.equal(remotePendingKindOf({ userQuestions: { active: [] } }), null)
  assert.equal(remotePendingKindOf({ userQuestions: { active: [{ state: 'closed' }] } }), null)
  assert.equal(remotePendingKindOf({ userQuestions: { active: [{ closed: true }] } }), null)
  assert.equal(
    remotePendingKindOf({
      userQuestions: {
        active: {
          a: { state: 'continued', questions: [{ id: 'q1', question: '?' }] },
        },
      },
    }),
    'question',
  )
})

test('mergeRemoteStatusEntries: 完成未读、正在查看与失败标记', async () => {
  const { mergeRemoteStatusEntries } = await loadClientModule()
  const statusByHost = new Map([['h1', new Map([['s1', reading('s1')], ['s2', reading('s2', { failed: true })]])]])
  const { value, changed } = mergeRemoteStatusEntries({
    base: new Map(),
    statusByHost,
    reading: new Map(),
    pendingKinds: new Map(),
    isViewing: (id) => id === 's2',
    runningOf: (id) => id === 's1',
  })
  assert.equal(changed, true)
  assert.equal(value.get('s1').completionUnread, true)
  assert.equal(value.get('s1').running, true)
  assert.equal(value.get('s2').completionUnread, false, '正在看的会话不亮完成点')
  assert.equal(value.get('s2').completionFailed, false)
})

test('mergeRemoteStatusEntries: manualUnread 即使正在查看也保留', async () => {
  const { mergeRemoteStatusEntries } = await loadClientModule()
  const statusByHost = new Map([['h1', new Map([['s1', reading('s1', { manualUnread: true })]])]])
  const { value } = mergeRemoteStatusEntries({
    base: new Map(),
    statusByHost,
    reading: new Map(),
    pendingKinds: new Map(),
    isViewing: () => true,
  })
  assert.equal(value.get('s1').completionUnread, true)
})

test('mergeRemoteStatusEntries: 无 reading 的 pending 也补进行，已有 pending 不覆盖', async () => {
  const { mergeRemoteStatusEntries } = await loadClientModule()
  const base = new Map([['s2', { running: true, pendingInteraction: { kind: 'question', key: 'q' } }]])
  const { value } = mergeRemoteStatusEntries({
    base,
    statusByHost: new Map(),
    reading: new Map(),
    pendingKinds: new Map([['s1', 'approval'], ['s2', 'plan-review']]),
    hasSession: () => true,
  })
  assert.deepEqual(value.get('s1').pendingInteraction, {
    kind: 'approval',
    key: 'multihost:pending:s1',
  })
  assert.equal(value.get('s2').pendingInteraction.kind, 'question')
})

test('mergeRemoteStatusEntries: 已删除会话的 pending 不再注入', async () => {
  const { mergeRemoteStatusEntries } = await loadClientModule()
  const { value } = mergeRemoteStatusEntries({
    base: new Map(),
    statusByHost: new Map(),
    reading: new Map(),
    pendingKinds: new Map([['gone', 'question']]),
    hasSession: () => false,
  })
  assert.equal(value.has('gone'), false)
})

test('mergeRemoteStatusEntries: reading 兜底与无变化返回原 base', async () => {
  const { mergeRemoteStatusEntries } = await loadClientModule()
  const base = new Map([['local', { running: false }]])
  const readingMap = new Map([['s1', { hostId: 'h1', record: reading('s1') }]])
  const merged = mergeRemoteStatusEntries({
    base,
    statusByHost: new Map(),
    reading: readingMap,
    pendingKinds: new Map(),
  })
  assert.equal(merged.changed, true)
  assert.equal(merged.value.get('s1').completionUnread, true)
  assert.equal(merged.value.get('local'), base.get('local'))

  const unchanged = mergeRemoteStatusEntries({
    base,
    statusByHost: new Map(),
    reading: new Map(),
    pendingKinds: new Map(),
  })
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.value, base)
})

test('applyRemoteStatusFrame: baseline/changed 落状态表，合并出官方行', async () => {
  const { applyRemoteStatusFrame, mergeRemoteStatusEntries, remoteStatusByHostSnapshot } = await loadClientModule()
  const ownerOf = (id) => (id === 's1' ? 'h1' : null)
  assert.equal(
    applyRemoteStatusFrame('h1', { type: 'baseline', items: [reading('s1')] }, ownerOf),
    true,
  )
  assert.equal(
    applyRemoteStatusFrame(
      'h1',
      { type: 'changed', state: reading('s1', { completedTurn: 3, failed: true }) },
      ownerOf,
    ),
    true,
  )
  const { value } = mergeRemoteStatusEntries({
    base: new Map(),
    statusByHost: remoteStatusByHostSnapshot(),
    reading: new Map(),
    pendingKinds: new Map(),
    hasSession: (id) => id === 's1',
  })
  assert.equal(value.get('s1').completionUnread, true)
  assert.equal(value.get('s1').completionFailed, true)
})

test('applyRemoteStatusFrame: 属于别的 Host 的会话帧被拒', async () => {
  const { applyRemoteStatusFrame, remoteStatusRecord } = await loadClientModule()
  const ownerOf = (id) => (id === 's2' ? 'h2' : null)
  const applied = applyRemoteStatusFrame(
    'h1',
    { type: 'changed', state: reading('s2', { completedTurn: 5 }) },
    ownerOf,
  )
  assert.equal(applied, false)
  assert.equal(remoteStatusRecord('s2'), null)
})

test('mergeRemoteStatusEntries: 非联邦会话（本机裸 id）不被远端状态覆盖', async () => {
  const { mergeRemoteStatusEntries } = await loadClientModule()
  const base = new Map([['local', { running: true }]])
  const { value } = mergeRemoteStatusEntries({
    base,
    statusByHost: new Map([['h1', new Map([['local', reading('local')], ['s1', reading('s1')]])]]),
    reading: new Map([['local', { hostId: 'h1', record: reading('local') }]]),
    pendingKinds: new Map(),
    hasSession: (id) => id === 's1',
  })
  assert.equal(value.get('local'), base.get('local'), '本机会话行必须原样保留')
  assert.equal(value.get('s1').completionUnread, true)
})
