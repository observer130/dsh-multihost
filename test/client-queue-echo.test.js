/**
 * 排队回显的退役依据：`inbox` 投影里被队列接管的 requestId。
 *
 * 远端队列行（QueueDock 的持久行）带 `source.rpcId`，就是发送时用的
 * requestId。合成 SessionBinding 必须从同一份投影认出「回显已被接受」，
 * 否则排队项被删除后回显会永远停在「发送中…」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

test('从两个 inbox target 收集用户队列行的 requestId', async () => {
  const { admittedQueueRequestIds } = await loadClientModule()
  const ids = admittedQueueRequestIds({
    inbox: {
      'next-turn': [
        { source: { kind: 'user', rpcId: 'r1' }, content: [] },
        { source: { kind: 'tool-jobs', form: 'notice' }, content: [] },
      ],
      'next-step': [
        { source: { kind: 'user', rpcId: 'r2' }, content: [] },
      ],
    },
  })
  assert.deepEqual([...ids].sort(), ['r1', 'r2'])
})

test('忽略缺 rpcId 的行与缺失/非对象 inbox', async () => {
  const { admittedQueueRequestIds } = await loadClientModule()
  assert.equal(admittedQueueRequestIds(undefined).size, 0)
  assert.equal(admittedQueueRequestIds({}).size, 0)
  const ids = admittedQueueRequestIds({
    inbox: {
      'next-turn': [
        { source: { kind: 'user' } },
        { source: { kind: 'user', rpcId: '' } },
        { source: { kind: 'system', rpcId: 'not-user' } },
        null,
      ],
    },
  })
  assert.equal(ids.size, 0)
})

test('inbox 出现同一 requestId 后，排队回显延迟一帧退役', async () => {
  const { createRemoteBinding } = await loadClientModule()
  const retirements = []
  const binding = createRemoteBinding({
    ctx: { extend: (options) => ({ ...options }), get: () => null },
    hostId: 'h_test',
    hostName: 'test',
    sessionId: 's_test',
    records: [],
    summary: { running: true, blank: false },
    values: { inbox: { 'next-turn': [], 'next-step': [] } },
    hasMore: false,
  })
  try {
    const submission = binding.session.beginSubmission({
      mode: 'queue',
      text: '排队中',
      attachments: [],
      onRetire: (retirement) => retirements.push(retirement),
    })
    const requestId = submission.requestId
    const before = binding.session.getSnapshot().pendingSubmissions
    assert.equal(before.length, 1)
    assert.equal(before[0].placement, 'queued')

    // 远端队列行到达：官方 QueueDock 用这一行替换本地回显
    binding.hydrate({
      records: [],
      values: {
        inbox: {
          'next-turn': [{ content: [{ type: 'text', text: '排队中' }], source: { kind: 'user', rpcId: requestId } }],
          'next-step': [],
        },
      },
    })
    // 退役排在一帧之后，给 QueueDock 先渲染持久行的机会
    assert.equal(binding.session.getSnapshot().pendingSubmissions.length, 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(binding.session.getSnapshot().pendingSubmissions.length, 0)
    assert.equal(retirements.length, 1)
    assert.equal(retirements[0].reason, 'observed')
  } finally {
    binding.dispose()
  }
})

test('空闲会话的 transcript 回显不能只凭 inbox 退役', async () => {
  const { createRemoteBinding } = await loadClientModule()
  const binding = createRemoteBinding({
    ctx: { extend: (options) => ({ ...options }), get: () => null },
    hostId: 'h_test',
    hostName: 'test',
    sessionId: 's_test',
    records: [],
    summary: { running: false, blank: false },
    values: { inbox: { 'next-turn': [], 'next-step': [] } },
    hasMore: false,
  })
  try {
    const submission = binding.session.beginSubmission({ mode: 'queue', text: '立即发送', attachments: [] })
    const before = binding.session.getSnapshot().pendingSubmissions
    assert.equal(before[0].placement, 'transcript')

    binding.hydrate({
      records: [],
      values: {
        inbox: {
          'next-turn': [{ source: { kind: 'user', rpcId: submission.requestId } }],
          'next-step': [],
        },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    // transcript 回显要等 user/message 入档，不能在 inbox 过渡态就消失
    assert.equal(binding.session.getSnapshot().pendingSubmissions.length, 1)
  } finally {
    binding.dispose()
  }
})

test('lastTurnLifecycle 只看一点：批次里最后一条 turn 生命周期事件', async () => {
  const { lastTurnLifecycle } = await loadClientModule()
  const event = (type, seq) => ({ type: 'event', event: { type, seq } })
  assert.equal(lastTurnLifecycle([]), null)
  assert.equal(lastTurnLifecycle([event('assistant/message', 5), { message: { text: 'x' } }]), null)
  assert.deepEqual(lastTurnLifecycle([event('turn/start', 10), event('assistant/message', 11)]), {
    type: 'turn/start',
    seq: 10,
  })
  // 同一批里既有收尾又有下一轮开场：末态仍是 running，不能按「出现过 turn/end」误清
  assert.deepEqual(
    lastTurnLifecycle([
      event('turn/start', 10),
      event('turn/end', 20),
      event('turn/start', 21),
      event('assistant/message', 22),
    ]),
    { type: 'turn/start', seq: 21 },
  )
  assert.equal(lastTurnLifecycle([event('turn/end', 20), event('turn/start', 21), event('turn/end', 30)])?.type, 'turn/end')
  // session/end-seed 也算收尾
  assert.equal(lastTurnLifecycle([event('session/end-seed', 7)])?.type, 'session/end-seed')
})

test('hasWaitingQueue 只把 queued / steering 当成排队，transcript 回显不算', async () => {
  const { hasWaitingQueue } = await loadClientModule()
  assert.equal(hasWaitingQueue(undefined), false)
  assert.equal(hasWaitingQueue([]), false)
  assert.equal(hasWaitingQueue([{ placement: 'transcript' }]), false)
  assert.equal(hasWaitingQueue([{ placement: 'transcript' }, { placement: 'queued' }]), true)
  assert.equal(hasWaitingQueue([{ placement: 'steering' }]), true)
})

test('mergeSummaryPatch：running 补开独立于 summary 是否变化，blank 只降不升', async () => {
  const { mergeSummaryPatch } = await loadClientModule()

  // summary 完全没变，但快照的 running 被误清成 false：/state 报 running=true 仍要能补开
  const silent = mergeSummaryPatch(
    { id: 's', title: 't', running: true, blank: false },
    { running: true, blank: false },
    { running: false, blank: false },
  )
  assert.equal(silent.changed, false)
  assert.deepEqual(silent.snapshotPatch, { running: true })
  assert.equal(silent.retitled, false)

  // blank 只降：snapshot.blank=false 时不能被迟到的 blank=true 弹回起始页
  const noResurrect = mergeSummaryPatch(
    { id: 's', title: 't', blank: true },
    { blank: true },
    { running: false, blank: false },
  )
  assert.equal(noResurrect.changed, false)
  assert.deepEqual(noResurrect.snapshotPatch, {})

  // 标题变化会标记 retitled；blank 降级和 running 补开可以同时发生
  const both = mergeSummaryPatch(
    { id: 's', title: '旧名', running: false, blank: true },
    { title: '新名', running: true, blank: false },
    { running: false, blank: true },
  )
  assert.equal(both.changed, true)
  assert.equal(both.retitled, true)
  assert.equal(both.summary.title, '新名')
  assert.deepEqual(both.snapshotPatch, { blank: false, running: true })
})

test('planTimelineCall：只拦 /timeline；edit 按会话归属分流，locale 广播到在线 Host', async () => {
  const { planTimelineCall } = await loadClientModule()
  const hostOfSession = (id) => (id === 'remote-session' ? 'h_remote' : null)

  assert.equal(planTimelineCall('/api', 'edit', { sessionId: 'remote-session' }, { hostOfSession }), null)
  assert.equal(planTimelineCall('/timeline', 'other', { sessionId: 'remote-session' }, { hostOfSession }), null)
  assert.equal(planTimelineCall('/timeline', 'edit', null, { hostOfSession }), null)
  assert.equal(planTimelineCall('/timeline', 'edit', { sessionId: 'local-session' }, { hostOfSession }), null)
  assert.equal(planTimelineCall('/timeline', 'edit', { sessionId: 'remote-session' }), null)
  assert.deepEqual(planTimelineCall('/timeline', 'edit', { sessionId: 'remote-session' }, { hostOfSession }), {
    kind: 'edit',
    hostId: 'h_remote',
  })

  assert.deepEqual(planTimelineCall('/timeline', 'locale', 'zh', { onlineHostIds: ['h_a', 'h_b', 'h_a'] }), {
    kind: 'locale',
    hostIds: ['h_a', 'h_b'],
  })
  assert.deepEqual(planTimelineCall('/timeline', 'locale', 'zh', { onlineHostIds: ['bad', null, ''] }), {
    kind: 'locale',
    hostIds: ['bad'],
  })
  assert.deepEqual(planTimelineCall('/timeline', 'locale', 'zh'), { kind: 'locale', hostIds: [] })
})
