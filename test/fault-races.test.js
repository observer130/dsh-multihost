import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import test from 'node:test'
import { createReadingTracker } from '../lib/reading.js'

// 单槽队列：手动释放每次读页，flush 只让 Promise 链排空，不依赖墙钟或真实网络。
function fixture(t) {
  const calls = []
  const warnings = []
  const tracker = createReadingTracker({
    concurrency: 1,
    logger: { warn: (message) => warnings.push(message) },
    readPage(host, rawId) {
      const gate = Promise.withResolvers()
      calls.push({ host, rawId, ...gate })
      return gate.promise
    },
  })
  t.after(() => tracker.stop())
  const observe = (host, updatedAt, running = false) =>
    tracker.observe(host, [{ sessionId: 'same', running, updatedAt }])
  const finish = (host) => {
    observe(host, 1, true)
    observe(host, 2)
  }
  return { tracker, calls, warnings, observe, finish }
}

function page(turn) {
  return { ok: true, records: [{ event: { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } }] }
}

test('阅读队列：读页拒绝释放并发槽，其他主机先执行，多轮更新只补读一次', async (t) => {
  const { tracker, calls, warnings, observe, finish } = fixture(t)
  const a = { id: 'a' }
  const b = { id: 'b' }
  finish(a)
  finish(b)
  observe(a, 3)
  observe(a, 4)
  assert.equal(calls.length, 1)
  calls[0].reject(new Error('offline'))
  await flush()
  assert.equal(warnings.length, 1)
  assert.equal(calls[1].host, b)
  calls[1].resolve(page(8))
  await flush()
  assert.equal(calls[2].host, a)
  calls[2].resolve(page(4))
  await flush()
  observe(a, 4)
  assert.equal(calls.length, 3)
  assert.equal(tracker.record('a', 'same').completedTurn, 4)
  assert.equal(tracker.record('b', 'same').completedTurn, 8)
})

test('阅读队列：停止后丢弃排队和补读任务，迟到的失败不再告警', async (t) => {
  const { tracker, calls, warnings, observe, finish } = fixture(t)
  const a = { id: 'a' }
  finish(a)
  observe(a, 3)
  finish({ id: 'b' })
  tracker.mark('a', 'same', { type: 'unread' })
  tracker.stop()
  calls[0].reject(new Error('late'))
  await flush()
  finish(a)
  assert.equal(calls.length, 1)
  assert.deepEqual(warnings, [])
  assert.equal(tracker.record('a', 'same'), null)
})

test('阅读队列：删除重加同 ID 后，旧排队任务不能借用新主机状态', async (t) => {
  const { tracker, calls, finish } = fixture(t)
  const old = { id: 'a' }
  const replacement = { id: 'a', name: 'replacement' }
  finish({ id: 'busy' })
  finish(old)
  tracker.dropHost(old.id)
  finish(replacement)
  calls[0].resolve(page(1))
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].host, replacement, '队列应跳过失效任务，直接用新配置读页')
  calls[1].resolve(page(7))
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(tracker.record('a', 'same').completedTurn, 7)
})

test('阅读队列：旧在途读页结束后不得向同 ID 新主机补发请求', async (t) => {
  const { tracker, calls, finish, observe } = fixture(t)
  const old = { id: 'a' }
  finish(old)
  observe(old, 3)
  tracker.dropHost(old.id)
  observe({ id: 'a' }, 4)
  calls[0].resolve(page(3))
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(tracker.record('a', 'same'), null)
})
