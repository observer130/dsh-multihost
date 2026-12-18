import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { virtualSessionId } from '../lib/identity.js'

let api
vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  __MULTIHOST_TEST__: true,
  window: { __ModuleLoader__: { load(module) { api = module.factory(() => ({})).__multihostTest } } },
})

test('本机、双远端同名会话和子代理互不覆盖', () => {
  const hosts = ['a', 'b'].map((hostId) => ({
    hostId, status: 'online',
    workspaces: [{ id: hostId, workspaceId: 'w', sessions: [{ rawId: 'same', pinned: hostId === 'a' }] }],
    subagents: [{ rawId: 'child', parentId: 'same' }],
  }))
  const snapshot = api.federationSnapshot({ hosts })
  assert.equal(snapshot.sessions.size, 4)
  assert.equal(snapshot.sessions.has('same'), false)
  assert.deepEqual([...snapshot.pinnedSessionIds], [virtualSessionId('a', 'same')])
  for (const { hostId } of hosts) {
    const id = virtualSessionId(hostId, 'same')
    assert.equal(snapshot.sessions.get(id).__multihostHostId, hostId)
    assert.equal(snapshot.workspaces.find((ws) => ws.workspaceId === hostId).sessionIds[0], id)
    assert.equal(snapshot.sessions.get(virtualSessionId(hostId, 'child')).parentId, id)
  }
})

test('协议边界只解包所属主机地址，保留用户内容和原参数', () => {
  const id = virtualSessionId('a', 'raw:id')
  const args = { request: { sessionId: id, address: { childSessionId: id }, title: id } }
  const wire = api.wireAddress('a', args)
  assert.equal(wire.request.sessionId, 'raw:id')
  assert.equal(wire.request.address.childSessionId, 'raw:id')
  assert.equal(wire.request.title, id)
  assert.equal(args.request.sessionId, id)
  assert.throws(() => api.wireAddress('b', args), /another host/)
})
