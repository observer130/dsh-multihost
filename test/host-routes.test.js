import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import test from 'node:test'
import { CODE } from '../lib/codes.js'
import { createPeers } from '../lib/peers.js'
import { createHostRoutes } from '../lib/host-routes.js'

const origin = 'https://fixture.invalid'
const sendJson = (_, status, body) => ({ status, body })
const post = (routes, parts, body) => routes.post({ method: 'POST', body }, null, parts)
const denied = { ok: false, code: CODE.AUTH_REQUIRED, message: 'expired' }

async function setup(t, overrides = {}) {
  // 实际主机状态机和持久化事务；不接网络、不写真实配置。
  for (const key of ['mkdir', 'writeFile', 'rename', 'chmod']) t.mock.method(fs, key, async () => {})
  const config = { requestTimeoutMs: 1000, probeIntervalMs: 5000 }
  const peers = createPeers({ config, logger: { info() {}, warn() {} }, probe: async () => ({
    ok: true, items: [{ sessionId: 's', cwd: '/a' }], cookieRefreshed: true, cookie: { header: 'fixture' },
  }) })
  t.after(peers.stop)
  const { hostId: id } = await peers.addHost({ origin })
  await peers.probeNow(id)
  const routes = createHostRoutes({ peers, config, readBody: req => req.body, sendJson, ...overrides })
  return { routes, peers, id }
}

test('请求体未到齐时停用并重新启用主机，不得继续旧配置的业务请求', async t => {
  const { routes, peers, id } = await setup(t)
  const gate = Promise.withResolvers()
  const requests = [
    [['sessions', 's', 'reading'], { action: { type: 'unread' } }],
    [['sessions', 's', 'rename'], { title: 'new' }],
    [['timeline'], { method: 'locale', payload: 'en' }],
    [['rpc'], { endpoint: 'session/rename', args: { request: { sessionId: 's', title: 'new' } } }],
  ].map(([parts, body]) => post(routes, [id, ...parts], gate.promise.then(() => body)))
  await peers.updateHost(id, { enabled: false })
  await peers.updateHost(id, { enabled: true })
  await peers.probeNow(id)
  gate.resolve()
  for (const result of await Promise.all(requests)) assert.equal(result.status, 409)
})

test('主动标记阅读跨越同地址删除重加，旧远端返回不得污染新实例', async t => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { routes, peers, id } = await setup(t, { call: () => { started.resolve(); return gate.promise } })
  const pending = post(routes, [id, 'sessions', 's', 'reading'], { action: { type: 'unread' } })
  await started.promise
  await peers.removeHost(id)
  await peers.addHost({ origin })
  await peers.probeNow(id)
  gate.resolve({ ok: true })
  assert.equal((await pending).status, 409)
  assert.equal(peers.state().hosts[0].workspaces[0].sessions[0].reading, undefined)
})

test('资产换 Cookie 期间换代，拒绝旧 Cookie 且不重放请求', async t => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let calls = 0
  const { routes, peers, id } = await setup(t, {
    readAsset: async () => { calls++; return denied },
    exchange: () => { started.resolve(); return gate.promise },
  })
  const pending = routes.asset(null, id, '/api/changes.summary?sessionId=s', 'GET')
  await started.promise
  await peers.updateHost(id, { token: 'replacement' })
  await peers.probeNow(id)
  gate.resolve({ ok: true, cookie: { header: 'expired' } })
  assert.equal((await pending).status, 409)
  assert.equal(peers.getHost(id).cookie.header, 'fixture')
  assert.equal(calls, 1)
})

test('HTTP 仅解包所属 Host 的协议地址，拒绝跨主机标识，不改写用户内容', async t => {
  const calls = []
  const { routes, id } = await setup(t, { call: async (_, endpoint, args) => {
    calls.push({ endpoint, args })
    return { ok: true }
  } })
  const sessionId = `multihost:${id}:sess:s`
  const foreign = 'multihost:other:sess:s'
  const request = { sessionId, title: foreign, content: { sessionId: foreign } }
  const rename = { endpoint: 'session/rename', args: { request } }
  assert.equal((await post(routes, [id, 'rpc'], rename)).status, 200)
  assert.deepEqual(calls[0].args.request, { ...request, sessionId: 's' })
  assert.equal(request.sessionId, sessionId)
  for (const field of ['sessionId', 'agentId', 'beforeSessionId', 'workspaceFileScopeId', 'parentSessionId', 'childSessionId']) {
    const args = { request: { address: { [field]: foreign } } }
    assert.equal((await post(routes, [id, 'rpc'], { ...rename, args })).status, 400)
  }
  assert.equal((await post(routes, [id, 'sessions', foreign, 'reading'], { action: { type: 'unread' } })).status, 400)
  assert.equal((await post(routes, [id, 'timeline'], { method: 'edit', payload: { sessionId: foreign } })).status, 400)
  assert.equal(routes.asset(null, id, `/api/changes.summary?sessionId=${foreign}`, 'GET').status, 400)
  assert.equal(routes.session(null, new URLSearchParams({ hostId: id, id: 's', parent: foreign })).status, 400)
  assert.equal(calls.length, 1)
})

test('浏览器断开 RPC 请求时中止远端调用且不再写响应', async t => {
  let signal = null
  const gate = Promise.withResolvers()
  const { routes, id } = await setup(t, {
    call: (_host, _endpoint, _args, options) => {
      signal = options?.signal
      return gate.promise
    },
  })
  const res = new EventEmitter()
  res.writableEnded = false
  const pending = routes.post(
    { method: 'POST', body: { endpoint: 'session/rename', args: { request: { sessionId: 's', title: 'new' } } } },
    res,
    [id, 'rpc'],
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(signal, '远端调用应收到 AbortSignal')
  assert.equal(signal.aborted, false)
  res.writableEnded = false
  res.emit('close')
  assert.equal(signal.aborted, true)
  gate.resolve({ ok: false, code: CODE.TIMEOUT, message: 'aborted' })
  const outcome = await pending
  assert.equal(outcome, undefined)
})
