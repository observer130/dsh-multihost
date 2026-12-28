import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// 真实 core + namespace 适配器；只替换宿主服务和最终 HTTP/WS 传输。
function fixture() {
  const calls = []
  const sockets = []
  const local = []
  const chunks = new Map()
  const window = { __ModuleLoader__: { load(def) { chunks.set(`./${def.chunk}`, def) } } }
  const sandbox = {
    window, URLSearchParams, setTimeout: () => 1, clearTimeout() {},
    console: { info() {}, warn() {} },
  }
  for (const name of ['core', 'compat']) {
    runInNewContext(readFileSync(new URL(`../lib/client.${name}.js`, import.meta.url), 'utf8'), sandbox)
  }
  const exports = chunks.get('./client.core.js').factory()
  const core = exports.createCore({ fetchImpl: async (path, options) => {
    calls.push({ path, ...JSON.parse(options.body) })
    return { ok: true, json: async () => ({ ok: true, value: { asOfSeq: 5 } }) }
  } })
  const service = { invokeRemote(...args) { local.push(args) } }
  const ctx = {
    remote: { namespaces: new Map([['session', { service }]]) },
    connection: { openWebSocket(path) {
      sockets.push(new URL(path, 'http://localhost'))
      return { addEventListener() {}, close() {} }
    } },
  }
  const sessions = new Map()
  const { createCompat } = chunks.get('./client.compat.js').factory(() => exports)
  createCompat({ core, ctx, federated: { sessions }, timers: new Set(),
    onDispose() {}, pollUntil(install) { install() },
  })()
  const invoke = (method, address) => service.invokeRemote({ descriptor: {
    namespace: 'session', method, ...(method === 'follow' ? { mode: 'stream' } : {}),
  } }, null, null, [{ address }])
  return { calls, local, sockets, sessions, core, invoke }
}

test('排序锚点与目标会话都还原裸 ID，跨机或嵌套虚拟地址在发包前拒绝', async () => {
  const { core, calls } = fixture()
  const send = beforeSessionId => core.remoteRpc('a', 'workspace/insertSessionBefore', {
    request: { sessionId: 'multihost:a:sess:s', beforeSessionId },
  })
  await send('multihost:a:sess:before:1')
  assert.deepEqual(calls[0].args.request, { sessionId: 's', beforeSessionId: 'before:1' })
  for (const id of ['multihost:b:sess:x', 'multihost:a:ws:x', 'multihost:a:sess:', 'multihost:a:sess:multihost:b:sess:x']) {
    await assert.rejects(send(id))
  }
  assert.equal(calls.length, 1)
})

test('子代理历史与只读流按嵌套地址改投，父子跨机时不发送', async () => {
  const { calls, local, sockets, sessions, invoke } = fixture()
  const address = { kind: 'subagent', parentSessionId: 'multihost:a:sess:p', childSessionId: 'multihost:a:sess:c', mode: 'one-shot' }
  sessions.set(address.childSessionId, { __multihostHostId: 'a' })
  // 0.4.0：session/events 直接转发，请求里的嵌套地址在发包前还原裸 ID。
  assert.equal((await invoke('events', address)).ok, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.request.address, { ...address, parentSessionId: 'p', childSessionId: 'c' })
  assert.ok(calls.every(call => call.path.endsWith('/hosts/a/rpc')))
  const stream = invoke('follow', address)
  stream[Symbol.asyncIterator]()
  assert.deepEqual(Object.fromEntries(sockets[0].searchParams), { hostId: 'a', parent: 'p', child: 'c', mode: 'one-shot' })
  stream.dispose()
  const mixed = { ...address, parentSessionId: 'multihost:b:sess:p' }
  assert.equal((await invoke('events', mixed)).ok, false)
  assert.throws(() => invoke('follow', mixed), /another host/)
  assert.equal(calls.length, 1)
  assert.equal(sockets.length, 1)
  assert.equal(local.length, 0)
  sessions.delete(address.childSessionId)
  sessions.set(address.parentSessionId, { __multihostHostId: 'a' })
  // 子会话没有 binding 时仍可按父会话归属改投。
  assert.equal((await invoke('events', address)).ok, true)
  assert.equal(calls.length, 2)
  // 完全没有归属的会话调用回到本机原实现。
  await invoke('events', { kind: 'session', sessionId: 'c' })
  assert.equal(local.length, 1)
})
