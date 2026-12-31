import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPeers } from '../lib/peers.js'

const origin = 'https://probe.invalid'
const success = { ok: true, items: [{ sessionId: 's', cwd: '/p', title: 'before' }] }
const rename = { request: { sessionId: 's', title: 'after' } }

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'probe-races-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const calls = []
  const peers = createPeers({
    config: { requestTimeoutMs: 1000, probeIntervalMs: 5000 },
    logger: { info() {}, warn() {} },
    probe(host, options) {
      return new Promise((resolve) => calls.push({ host, options, resolve }))
    },
  })
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { hostId: id } = await peers.addHost({ origin })
  return { peers, calls, id }
}

test('令牌更新触发新探活，旧请求不能提交 cookie，主动探活等待同一代际', async (t) => {
  const { peers, calls, id } = await setup(t)
  const old = peers.probeNow(id)
  await peers.updateHost(id, { token: 'new' })
  assert.equal(calls[0].host.token, '')
  assert.equal(calls[1].host.token, 'new')
  calls[0].resolve({ ...success, cookieRefreshed: true, cookie: { header: 'old' } })
  await old
  assert.equal(peers.getHost(id).cookie, null)
  const pending = peers.probeNow(id)
  assert.equal(calls.length, 2)
  calls[1].resolve(success)
  assert.equal((await pending).hosts[0].status, 'online')
})

test('旧探活不覆盖改名回显，停用后不再探活', async (t) => {
  const { peers, calls, id } = await setup(t)
  calls[0].resolve(success)
  await peers.probeNow(id)
  const probe = peers.probeNow(id)
  assert.equal(peers.applyLocalEcho(id, 'session/rename', rename, {}), true)
  calls[1].resolve(success)
  assert.equal((await probe).hosts[0].workspaces[0].sessions[0].title, 'after')
  let closed = 0
  peers.trackStream(id, () => closed++)
  peers.trackStream(id, () => closed++)()
  await peers.updateHost(id, { enabled: false, token: 'new' })
  assert.equal(closed, 1)
  assert.equal(peers.getEnabledHost(id), null)
  assert.equal(peers.getHost(id).enabled, false)
  await peers.probeNow(id)
  assert.equal(calls.length, 2)
})

test('删除重加后旧探活和在途 RPC 均无法回写新实例', async (t) => {
  const { peers, calls, id } = await setup(t)
  const generation = peers.captureGeneration(id)
  const pending = peers.probeNow(id)
  await peers.removeHost(id)
  await peers.addHost({ origin })
  calls[1].resolve(success)
  await peers.probeNow(id)
  calls[0].resolve({ ok: true, items: [] })
  await pending
  assert.equal(peers.hasSession(id, 's'), true)
  assert.equal(peers.applyLocalEcho(id, 'session/rename', rename, {}, generation), false)
})
