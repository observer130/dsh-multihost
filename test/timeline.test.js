/**
 * 时间线写通道：`/timeline/<method>` 的 Connection 命名通道信封。
 *
 * 0.3.0 时间线插件不用 `/api`，而是 `POST /timeline/edit`（`payload` 直接放在
 * 信封里，不是 `payload.args`）；响应是 `{ type: 'server-response', rpcId, result }`。
 * 这里锁住校验函数与 `callRemoteChannel` 的信封/错误映射；路由层转发在
 * `rpc-passthrough.test.js` 里走完整链路。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { CODE } from '../lib/codes.js'
import { callRemoteChannel, exchangeCookie } from '../lib/remote.js'
import { TIMELINE_CHANNEL, TIMELINE_METHODS, callTimeline, isTimelineMethod, validateTimelineCall } from '../lib/timeline.js'
import { createMockHost } from './support/mock-host.js'

/** 换好 cookie 的 Host 描述。 */
async function hostWithCookie(mock, extra = {}) {
  const exchanged = await exchangeCookie(mock.host())
  assert.equal(exchanged.ok, true, `换 cookie 失败：${JSON.stringify(exchanged)}`)
  return { ...mock.host(), cookie: exchanged.cookie, ...extra }
}

test('方法白名单只有 edit / locale', () => {
  assert.deepEqual([...TIMELINE_METHODS], ['edit', 'locale'])
  assert.equal(TIMELINE_CHANNEL, '/timeline')
  assert.equal(isTimelineMethod('edit'), true)
  assert.equal(isTimelineMethod('locale'), true)
  assert.equal(isTimelineMethod('remove'), false)
  assert.equal(isTimelineMethod('control'), false)
  assert.equal(isTimelineMethod(''), false)
  assert.equal(isTimelineMethod(undefined), false)
})

test('validateTimelineCall：edit 要普通对象且 sessionId 合法；locale 要短字符串', () => {
  assert.equal(validateTimelineCall('edit', { sessionId: 's1', action: 'control' }), null)
  assert.equal(validateTimelineCall('locale', 'zh'), null)

  assert.match(validateTimelineCall('remove', {}), /method/)
  assert.match(validateTimelineCall('edit', null), /payload/)
  assert.match(validateTimelineCall('edit', []), /payload/)
  assert.match(validateTimelineCall('edit', 's1'), /payload/)
  assert.match(validateTimelineCall('edit', {}), /sessionId/)
  assert.match(validateTimelineCall('edit', { sessionId: '  ' }), /sessionId/)
  assert.match(validateTimelineCall('edit', { sessionId: 42 }), /sessionId/)
  assert.match(validateTimelineCall('edit', { sessionId: 'x'.repeat(257) }), /sessionId/)
  assert.match(validateTimelineCall('locale', ''), /locale/)
  assert.match(validateTimelineCall('locale', null), /locale/)
  assert.match(validateTimelineCall('locale', 'x'.repeat(65)), /locale/)
  assert.match(validateTimelineCall('locale', { lang: 'zh' }), /locale/)
})

test('callTimeline 用 Connection 信封发 POST /timeline/edit，payload 原样进信封', async (t) => {
  const mock = await createMockHost()
  t.after(() => mock.close())
  const host = await hostWithCookie(mock)
  const result = await callTimeline(host, 'edit', { sessionId: 's1', action: 'control', target: { kind: 'tree', tree: 't1' }, intent: 'pause' })
  assert.deepEqual(result, { ok: true, result: { ok: true, value: { accepted: true } } })
  assert.equal(mock.calls.timeline.length, 1)
  const call = mock.calls.timeline[0]
  assert.equal(call.method, 'edit')
  assert.equal(call.badEnvelope, false)
  assert.deepEqual(call.payload, { sessionId: 's1', action: 'control', target: { kind: 'tree', tree: 't1' }, intent: 'pause' })
  // 与 `/api` 的关键差别：payload 直接在信封里，没有 payload.args
  assert.equal(call.envelope.type, 'client-request')
  assert.equal(call.envelope.method, 'edit')
  assert.equal(typeof call.envelope.rpcId, 'string')
  assert.ok(call.envelope.rpcId.length > 10)
  assert.equal(call.envelope.payload.args, undefined)
  assert.equal(mock.calls.api.length, 0, '时间线通道不该打到 /api')
})

test('callTimeline 原样带回远端业务拒绝（HTTP 仍 200）', async (t) => {
  const error = { code: 'timeline/request-failed', message: 'session "s1" not found', details: { reason: 'x' } }
  const mock = await createMockHost({ timelineError: error })
  t.after(() => mock.close())
  const host = await hostWithCookie(mock)
  const result = await callTimeline(host, 'locale', 'zh')
  assert.deepEqual(result, { ok: true, result: { ok: false, error } })
})

test('callTimeline 错误映射：缺 cookie / 401 / 403 / 404 / 500', async (t) => {
  const mock = await createMockHost()
  t.after(() => mock.close())

  const noCookie = await callTimeline(mock.host(), 'edit', { sessionId: 's1' })
  assert.equal(noCookie.ok, false)
  assert.equal(noCookie.code, CODE.AUTH_REQUIRED)
  assert.equal(mock.calls.timeline.length, 0, '没有 cookie 时不发请求')

  const host = await hostWithCookie(mock)
  const expired = await callRemoteChannel({ ...host, cookie: { header: 'dsh-auth-mock=stale; Path=/' } }, '/timeline', 'edit', { sessionId: 's1' })
  assert.equal(expired.ok, false)
  assert.equal(expired.code, CODE.AUTH_REQUIRED)

  const missing = await callRemoteChannel(host, '/nope', 'edit', { sessionId: 's1' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, CODE.INCOMPATIBLE)
  assert.match(missing.message, /通道|插件/)

  const rejected = await createMockHost({ rejectTimeline: true })
  t.after(() => rejected.close())
  const rejectedHost = await hostWithCookie(rejected)
  const forbidden = await callTimeline(rejectedHost, 'edit', { sessionId: 's1' })
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.code, CODE.INCOMPATIBLE)
  assert.match(forbidden.message, /信任/)

  const broken = await createMockHost({ timelineStatus: 500 })
  t.after(() => broken.close())
  const brokenHost = await hostWithCookie(broken)
  const serverError = await callTimeline(brokenHost, 'edit', { sessionId: 's1' })
  assert.equal(serverError.ok, false)
  assert.equal(serverError.code, CODE.INCOMPATIBLE)
  assert.match(serverError.message, /HTTP 500/)
})

test('callRemoteChannel 拒绝坏响应：非 server-response / rpcId 不匹配 / 缺 result', async (t) => {
  const cases = [
    {
      body: { type: 'nope', rpcId: 'x', result: { ok: true } },
      pattern: /server-response/,
    },
    {
      // rpcId 与请求不同：模拟串包/旧响应
      body: { type: 'server-response', rpcId: 'another-rpc', result: { ok: true } },
      pattern: /rpcId/,
    },
    {
      // 缺 rpcId 同样视为不匹配
      body: { type: 'server-response', result: { ok: true } },
      pattern: /rpcId/,
    },
    {
      // rpcId 合法但 result 缺失/非对象
      body: { type: 'server-response', rpcId: 'ECHO', result: null },
      pattern: /result/,
    },
  ]
  for (const item of cases) {
    const mock = await createMockHost({
      handle({ req, res, url, calls }) {
        if (req.method === 'POST' && url.pathname.startsWith('/timeline/')) {
          const method = url.pathname.slice('/timeline/'.length)
          // 需要读到请求体拿 rpcId；直接把响应延迟到 body 到达之后
          let raw = ''
          req.on('data', (chunk) => {
            raw += chunk
          })
          req.on('end', () => {
            const request = JSON.parse(raw)
            calls.timeline.push({ method, payload: request.payload, envelope: request, badEnvelope: false })
            const body = item.body.rpcId === 'ECHO' ? { ...item.body, rpcId: request.rpcId } : item.body
            const out = JSON.stringify(body)
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) })
            res.end(out)
          })
          return true
        }
        return false
      },
    })
    t.after(() => mock.close())
    const host = await hostWithCookie(mock)
    const result = await callTimeline(host, 'locale', 'zh')
    assert.equal(result.ok, false, JSON.stringify(item.body))
    assert.equal(result.code, CODE.INCOMPATIBLE)
    assert.match(result.message, item.pattern)
  }
})

test('callRemoteChannel 拒绝非 JSON 响应', async (t) => {
  const mock = await createMockHost({
    handle({ req, res, url, calls }) {
      if (req.method === 'POST' && url.pathname.startsWith('/timeline/')) {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          const request = JSON.parse(raw)
          calls.timeline.push({ method: 'locale', payload: request.payload, envelope: request, badEnvelope: false })
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('not json')
        })
        return true
      }
      return false
    },
  })
  t.after(() => mock.close())
  const host = await hostWithCookie(mock)
  const result = await callTimeline(host, 'locale', 'zh')
  assert.equal(result.ok, false)
  assert.equal(result.code, CODE.INCOMPATIBLE)
  assert.match(result.message, /JSON/)
})
