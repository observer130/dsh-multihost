import assert from 'node:assert/strict'
import test from 'node:test'

import { CODE } from '../lib/codes.js'
import { markRemoteReading } from '../lib/reading.js'

const action = { type: 'read', throughTurn: 2 }
const host = { id: 'h1', cookie: { header: 'dsh-auth=1' } }
const record = { sessionId: 's1', completedTurn: 2, failed: false, readTurn: 2, manualUnread: false }

function fakeRemote(result) {
  const calls = []
  const call = async (...args) => {
    calls.push(args)
    return typeof result === 'function' ? result(...args) : result
  }
  return { calls, call }
}

test('远端写成功且本机有记录：200 + reading，只调一次 sessionStatus/mark', async () => {
  const remote = fakeRemote({ ok: true })
  const marks = []
  const outcome = await markRemoteReading({
    host,
    sessionId: 's1',
    action,
    call: remote.call,
    timeoutMs: 123,
    mark: (...args) => {
      marks.push(args)
      return record
    },
  })
  assert.deepEqual(outcome, { ok: true, status: 200, body: { ok: true, reading: record } })
  assert.deepEqual(remote.calls[0].slice(0, 3), [host, 'sessionStatus/mark', { sessionId: 's1', action }])
  assert.deepEqual(remote.calls[0][3], { timeoutMs: 123 })
  assert.deepEqual(marks, [['h1', 's1', action]])
})

test('远端写成功但本机没有兼容记录：仍回 200（回归：不能 404）', async () => {
  const remote = fakeRemote({ ok: true })
  const outcome = await markRemoteReading({ host, sessionId: 's1', action, call: remote.call, mark: () => null })
  assert.equal(outcome.status, 200)
  assert.deepEqual(outcome.body, { ok: true })
})

test('远端 AUTH_REQUIRED 但本机有记录：先更新本机再回 200（回归）', async () => {
  const remote = fakeRemote({ ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' })
  const outcome = await markRemoteReading({ host, sessionId: 's1', action, call: remote.call, mark: () => record })
  assert.equal(outcome.status, 200)
  assert.deepEqual(outcome.body.reading, record)
})

test('远端 AUTH_REQUIRED 且本机无记录：401 透出', async () => {
  const remote = fakeRemote({ ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' })
  const outcome = await markRemoteReading({ host, sessionId: 's1', action, call: remote.call, mark: () => null })
  assert.equal(outcome.status, 401)
  assert.equal(outcome.body.code, CODE.AUTH_REQUIRED)
})

test('远端普通失败且本机无记录：404', async () => {
  const remote = fakeRemote({ ok: false, code: CODE.INCOMPATIBLE, message: 'HTTP 500' })
  const outcome = await markRemoteReading({ host, sessionId: 's1', action, call: remote.call, mark: () => null })
  assert.equal(outcome.status, 404)
  assert.equal(outcome.body.ok, false)
})

test('没有 cookie 时不碰远端，只写本机记录', async () => {
  const remote = fakeRemote({ ok: true })
  const outcome = await markRemoteReading({
    host: { id: 'h1' },
    sessionId: 's1',
    action,
    call: remote.call,
    mark: () => record,
  })
  assert.equal(remote.calls.length, 0)
  assert.equal(outcome.status, 200)
})

test('远端调用抛错按不可达处理，不冒泡', async () => {
  const call = async () => {
    throw new Error('socket hang up')
  }
  const outcome = await markRemoteReading({ host, sessionId: 's1', action, call, mark: () => null })
  assert.equal(outcome.status, 404)
})
