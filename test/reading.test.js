import test from 'node:test'
import assert from 'node:assert/strict'

import { applyReadAction, createReadingTracker, lastTurnOutcome } from '../lib/reading.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('lastTurnOutcome 只认最后一个 turn/end，aborted 不算失败', () => {
  const records = [
    { event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } } },
    { event: { type: 'assistant/attempt', data: {} } },
    { event: { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } },
    { event: { type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } } },
  ]
  assert.deepEqual(lastTurnOutcome(records), { completedTurn: 3, failed: false })
  assert.deepEqual(
    lastTurnOutcome([{ event: { type: 'turn/end', data: { turn: 2, reason: { kind: 'error' } } } }]),
    { completedTurn: 2, failed: true },
  )
  assert.equal(lastTurnOutcome([]), null)
  assert.equal(lastTurnOutcome([{ event: { type: 'turn/start', data: { turn: 1 } } }]), null)
})

test('applyReadAction 对齐官方 reading 语义', () => {
  const record = { completedTurn: 5, failed: false, readTurn: 2, manualUnread: false }
  assert.deepEqual(
    applyReadAction(record, { type: 'read', throughTurn: 9 }),
    { completedTurn: 5, failed: false, readTurn: 5, manualUnread: false },
  )
  assert.deepEqual(
    applyReadAction(record, { type: 'unread' }),
    { completedTurn: 5, failed: false, readTurn: 2, manualUnread: true },
  )
  assert.deepEqual(
    applyReadAction({ ...record, manualUnread: true }, { type: 'acknowledge', throughTurn: 4 }),
    { completedTurn: 5, failed: false, readTurn: 4, manualUnread: true },
  )
  assert.deepEqual(
    applyReadAction({ ...record, manualUnread: true }, { type: 'read', throughTurn: 4 }),
    { completedTurn: 5, failed: false, readTurn: 4, manualUnread: false },
  )
})

test('tracker 首次只建基线，结束后读一次并生成记录', async () => {
  const calls = []
  const tracker = createReadingTracker({
    readPage: async (host, rawId, limit, options) => {
      calls.push({ hostId: host.id, rawId, limit, options })
      return {
        ok: true,
        records: [{ event: { type: 'turn/end', data: { turn: 7, reason: { kind: 'error' } } } }],
      }
    },
  })
  const host = { id: 'h_1' }
  tracker.observe(host, [{ sessionId: 's1', running: true, updatedAt: 10, blank: false }])
  await tick()
  assert.equal(calls.length, 0, '首次看到会话不该把历史完成当成新未读')

  tracker.observe(host, [{ sessionId: 's1', running: false, updatedAt: 20, blank: false }])
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rawId, 's1')
  assert.equal(calls[0].limit, 20)
  assert.deepEqual(tracker.record('h_1', 's1'), {
    sessionId: 's1',
    completedTurn: 7,
    failed: true,
    readTurn: 0,
    manualUnread: false,
  })

  // 同一版 updatedAt 再观察不会重复读历史。
  tracker.observe(host, [{ sessionId: 's1', running: false, updatedAt: 20, blank: false }])
  await tick()
  assert.equal(calls.length, 1)

  const decorated = tracker.decorate('h_1', [{
    sessions: [{ rawId: 's1', title: 'a' }],
  }])
  assert.equal(decorated[0].sessions[0].reading.failed, true)
  assert.equal(decorated[0].sessions[0].title, 'a')
  assert.equal(decorated[0].sessions[0].reading.sessionId, 's1')
  tracker.stop()
})

test('tracker 读失败后下一轮会重试', async () => {
  let calls = 0
  const tracker = createReadingTracker({
    readPage: async () => {
      calls += 1
      if (calls === 1) return { ok: false, code: 'unreachable', message: 'down' }
      return { ok: true, records: [{ event: { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } }] }
    },
  })
  const host = { id: 'h_2' }
  tracker.observe(host, [{ sessionId: 's1', running: true, updatedAt: 1 }])
  tracker.observe(host, [{ sessionId: 's1', running: false, updatedAt: 2 }])
  await tick()
  assert.equal(calls, 1)
  tracker.observe(host, [{ sessionId: 's1', running: false, updatedAt: 2 }])
  await tick()
  assert.equal(calls, 2)
  assert.equal(tracker.record('h_2', 's1').completedTurn, 2)
  tracker.stop()
})

test('mark 支持先标记未读、再已读，且不动原始记录', () => {
  const tracker = createReadingTracker({ readPage: async () => ({ ok: true, records: [] }) })
  const unread = tracker.mark('h_1', 's1', { type: 'unread' })
  assert.equal(unread.manualUnread, true)
  assert.equal(unread.completedTurn, 0)
  assert.equal(tracker.mark('h_1', 'missing', { type: 'read' }), null)
  const read = tracker.mark('h_1', 's1', { type: 'read' })
  assert.equal(read.manualUnread, false)
  tracker.stop()
})
