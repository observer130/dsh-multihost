/**
 * 宿主端状态生命周期契约（第二阶段行为基线）。
 *
 * 只通过 `createPeers` 暴露的门面与注入的探活函数驱动，不依赖内部 Map 名称
 * 或私有函数：配置写盘事务、启停与代际、删除重建、流跟踪、快照/缓存与错误观测。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { registryPath, writeCache, writeRegistry } from '../lib/config.js'
import { hostIdFromOrigin } from '../lib/identity.js'
import { createPeers } from '../lib/peers.js'

const ORIGIN = 'https://state.invalid'

function sessionItem(id, title = id) {
  return {
    sessionId: id,
    cwd: '/work/a',
    updatedAt: 10,
    running: false,
    projections: { values: { title } },
  }
}

function ok(items = [], extra = {}) {
  return {
    ok: true,
    status: 'online',
    code: null,
    message: '',
    latencyMs: 1,
    items,
    registry: null,
    registryError: null,
    compatError: null,
    cookieRefreshed: false,
    cookie: null,
    ...extra,
  }
}

function fail(code = 'unreachable', message = 'down', latencyMs = 2) {
  return { ok: false, status: code, code, message, latencyMs }
}

function sessionOf(host, rawId) {
  return (host.workspaces ?? []).flatMap((ws) => ws.sessions ?? []).find((s) => s.rawId === rawId) ?? null
}

async function flushTurn() {
  await new Promise((resolve) => setImmediate(resolve))
}

async function setup(t, { config = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'host-state-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const calls = []
  const logs = []
  const peers = createPeers({
    config: { requestTimeoutMs: 1000, probeIntervalMs: 5000, ...config },
    logger: {
      info: (message) => logs.push(String(message)),
      warn: (message) => logs.push(String(message)),
    },
    probe(host, options) {
      return new Promise((resolve) => calls.push({ host, options, resolve }))
    },
  })
  t.after(async () => {
    peers.stop()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setTimeout(resolve, 20))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })
  return { peers, calls, logs, home, id: hostIdFromOrigin(ORIGIN) }
}

test('写盘失败不发布配置，也不扰动代际、流与探活；成功写入后才生效', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, token: 'old-token', name: 'old' })
  const online = peers.probeNow(id)
  calls[0].resolve(ok([sessionItem('s', 'before')]))
  await online
  const generation = peers.captureGeneration(id)
  let closed = 0
  peers.trackStream(id, () => { closed += 1 })

  const realRename = fs.rename.bind(fs)
  let failWrites = 0
  t.mock.method(fs, 'rename', async (source, target) => {
    if (failWrites > 0 && target === registryPath()) {
      failWrites -= 1
      throw new Error('ENOSPC')
    }
    return realRename(source, target)
  })

  failWrites = 1
  await assert.rejects(
    peers.updateHost(id, { name: 'draft', enabled: false, token: '', allowSelfSigned: true }),
    { code: 'registry-write-failed', message: '主机配置保存失败' },
  )
  let state = peers.state().hosts[0]
  assert.equal(state.name, 'old')
  assert.equal(state.enabled, true)
  assert.equal(state.hasToken, true)
  assert.equal(state.allowSelfSigned, false)
  assert.equal(peers.captureGeneration(id), generation)
  assert.equal(closed, 0)
  assert.equal(calls.length, 1)

  failWrites = 1
  await assert.rejects(
    peers.removeHost(id),
    { code: 'registry-write-failed', message: '主机配置保存失败' },
  )
  assert.equal(peers.hostCount(), 1)
  assert.notEqual(peers.getEnabledHost(id), null)
  assert.equal(peers.captureGeneration(id), generation)
  assert.equal(closed, 0)
  assert.equal(calls.length, 1)

  await peers.updateHost(id, { name: 'saved', token: 'next-token' })
  state = peers.state().hosts[0]
  assert.equal(state.name, 'saved')
  assert.notEqual(peers.captureGeneration(id), generation)
  assert.equal(closed, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].host.token, 'next-token')

  const pending = peers.probeNow(id)
  calls[1].resolve(ok())
  await pending
  await peers.updateHost(id, { enabled: false })
  assert.equal(peers.captureGeneration(id), null)
  assert.equal(peers.getEnabledHost(id), null)
  assert.equal(peers.state().hosts[0].status, 'disabled')
  assert.equal(calls.length, 2)
})

test('停用撤销访问边界并立即关闭全部流，单个流关闭异常不阻断其他', async (t) => {
  const { peers, calls, logs, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, token: 'secret-token', name: 'alpha' })
  const online = peers.probeNow(id)
  calls[0].resolve(ok([sessionItem('s')]))
  await online
  const generation = peers.captureGeneration(id)

  const closed = []
  const untrack = peers.trackStream(id, () => closed.push('first'))
  peers.trackStream(id, () => {
    closed.push('second')
    throw new Error('close failed')
  })
  peers.trackStream(id, () => closed.push('third'))
  untrack()

  await peers.updateHost(id, { enabled: false })
  assert.deepEqual(closed, ['second', 'third'])
  assert.ok(logs.some((line) => line.includes('[multihost] 流关闭失败')))
  assert.equal(logs.join('\n').includes('secret-token'), false)
  assert.equal(peers.getEnabledHost(id), null)
  assert.equal(peers.state().hosts[0].enabled, false)
  assert.equal(peers.captureGeneration(id), null)
  assert.equal(peers.state().hosts[0].status, 'disabled')

  let immediate = 0
  peers.trackStream(id, () => { immediate += 1 })
  assert.equal(immediate, 1)
  let unknown = 0
  peers.trackStream('h_missing', () => { unknown += 1 })
  assert.equal(unknown, 1)

  const blocked = await peers.probeNow(id)
  assert.equal(blocked.hosts[0].status, 'disabled')
  assert.equal(calls.length, 1)

  await peers.updateHost(id, { enabled: true })
  const nextGeneration = peers.captureGeneration(id)
  assert.ok(nextGeneration)
  assert.notEqual(nextGeneration, generation)
  assert.equal(calls.length, 2)
  let freshClosed = 0
  peers.trackStream(id, () => { freshClosed += 1 })
  const pending = peers.probeNow(id)
  calls[1].resolve(ok())
  await pending
  assert.equal(freshClosed, 0)
  assert.equal(peers.state().hosts[0].status, 'online')
})

test('stop 关闭已跟踪流并拒绝后续探活、回写与流登记', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN })
  const initial = peers.probeNow(id)
  calls[0].resolve(ok())
  await initial
  let closed = 0
  peers.trackStream(id, () => { closed += 1 })
  const generation = peers.captureGeneration(id)
  const stale = peers.probeNow(id)
  assert.equal(calls.length, 2)

  peers.stop()
  assert.equal(closed, 1)
  assert.equal(peers.captureGeneration(id), null)
  assert.equal(peers.getEnabledHost(id), null)
  assert.equal(
    peers.applyLocalEcho(id, 'session/rename', { request: { sessionId: 's', title: 'x' } }, {}, generation),
    false,
  )

  let immediate = 0
  peers.trackStream(id, () => { immediate += 1 })
  assert.equal(immediate, 1)
  const after = await peers.probeNow(id)
  assert.equal(after.ok, true)
  assert.equal(calls.length, 2)

  calls[1].resolve(ok([sessionItem('s', 'late')]))
  await stale
  assert.equal(peers.hasSession(id, 's'), false)
})

test('删除后同 origin 重新登记：快照、失败状态、流与代际不复用', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, name: 'first', token: 'secret' })
  const first = peers.probeNow(id)
  calls[0].resolve(ok([sessionItem('s', 'old')]))
  await first
  let host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.equal(peers.hasSession(id, 's'), true)
  const firstFetchedAt = host.fetchedAt
  assert.ok(firstFetchedAt > 0)

  const failing = peers.probeNow(id)
  calls[1].resolve(fail('unreachable', 'old failure'))
  await failing
  host = peers.state().hosts[0]
  assert.equal(host.status, 'unreachable')
  assert.equal(host.stale, true)
  assert.equal(host.message, 'old failure')
  assert.equal(sessionOf(host, 's').title, 'old')

  let closed = 0
  peers.trackStream(id, () => { closed += 1 })
  const oldGeneration = peers.captureGeneration(id)
  const stale = peers.probeNow(id)
  assert.equal(calls.length, 3)

  assert.equal(await peers.removeHost(id), true)
  assert.equal(closed, 1)
  assert.equal(peers.hostCount(), 0)
  assert.equal(peers.getEnabledHost(id), null)
  assert.equal(peers.captureGeneration(id), null)
  assert.deepEqual(peers.state().hosts, [])

  const readded = await peers.addHost({ origin: ORIGIN, name: 'second', token: 'secret' })
  assert.equal(readded.hostId, id)
  assert.equal(calls.length, 4)
  const newGeneration = peers.captureGeneration(id)
  assert.notEqual(newGeneration, oldGeneration)
  host = peers.state().hosts[0]
  assert.equal(host.name, 'second')
  assert.equal(host.status, 'unreachable')
  assert.equal(host.message, '尚未探活')
  assert.equal(host.code, null)
  assert.equal(host.fetchedAt, 0)
  assert.notEqual(host.fetchedAt, firstFetchedAt)
  assert.equal(host.stale, true)
  assert.deepEqual(host.workspaces, [])
  assert.equal(peers.hasSession(id, 's'), false)

  calls[2].resolve(ok([sessionItem('s', 'ghost')]))
  await stale
  host = peers.state().hosts[0]
  assert.equal(host.status, 'unreachable')
  assert.equal(host.message, '尚未探活')
  assert.equal(host.fetchedAt, 0)
  assert.deepEqual(host.workspaces, [])
  assert.equal(peers.captureGeneration(id), newGeneration)
  assert.equal(closed, 1)

  const fresh = peers.probeNow(id)
  calls[3].resolve(ok([]))
  await fresh
  host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.equal(host.stale, false)
  assert.ok(host.fetchedAt > 0)
  assert.deepEqual(host.workspaces, [])
  assert.equal(peers.hasSession(id, 's'), false)
  assert.equal(
    peers.applyLocalEcho(id, 'session/rename', { request: { sessionId: 's', title: 'ghost' } }, {}, oldGeneration),
    false,
  )
})

test('name 与 order 不改变代际、不触发探活也不关闭流', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, name: 'old' })
  const first = peers.probeNow(id)
  calls[0].resolve(ok([sessionItem('s', 'before')]))
  await first
  const generation = peers.captureGeneration(id)
  let closed = 0
  peers.trackStream(id, () => { closed += 1 })
  const pending = peers.probeNow(id)
  assert.equal(calls.length, 2)

  await peers.updateHost(id, { name: 'renamed', order: 7 })
  assert.equal(calls.length, 2)
  assert.equal(peers.captureGeneration(id), generation)
  assert.equal(closed, 0)
  let host = peers.state().hosts[0]
  assert.equal(host.name, 'renamed')
  assert.equal(host.order, 7)

  calls[1].resolve(ok([sessionItem('s', 'from-probe')]))
  await pending
  host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.equal(host.name, 'renamed')
  assert.equal(host.order, 7)
  assert.equal(sessionOf(host, 's').title, 'from-probe')
  assert.equal(peers.captureGeneration(id), generation)
  assert.equal(closed, 0)
})

test('令牌变更换新代际：旧探活不能提交，旧代际回显被拒', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, token: 'old-token' })
  assert.equal(calls[0].host.token, 'old-token')
  const oldGeneration = peers.captureGeneration(id)
  const initial = peers.probeNow(id)
  let closed = 0
  peers.trackStream(id, () => { closed += 1 })

  await peers.updateHost(id, { token: 'new-token' })
  assert.equal(closed, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].host.token, 'new-token')
  const currentGeneration = peers.captureGeneration(id)
  assert.notEqual(currentGeneration, oldGeneration)

  calls[0].resolve(ok([sessionItem('ghost', 'ghost')], {
    cookieRefreshed: true,
    cookie: { header: 'old-cookie-value', savedAt: 1 },
  }))
  await initial
  let host = peers.state().hosts[0]
  assert.equal(host.status, 'unreachable')
  assert.equal(host.message, '尚未探活')
  assert.equal(host.hasCookie, false)
  assert.deepEqual(host.workspaces, [])
  assert.equal(peers.hasSession(id, 'ghost'), false)
  assert.equal(peers.captureGeneration(id), currentGeneration)

  const fresh = peers.probeNow(id)
  calls[1].resolve(ok([sessionItem('s', 'stable')]))
  await fresh
  host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.equal(sessionOf(host, 's').title, 'stable')

  assert.equal(
    peers.applyLocalEcho(id, 'session/rename', { request: { sessionId: 's', title: 'old echo' } }, {}, oldGeneration),
    false,
  )
  assert.equal(sessionOf(peers.state().hosts[0], 's').title, 'stable')
  assert.equal(
    peers.applyLocalEcho(id, 'session/rename', { request: { sessionId: 's', title: 'new echo' } }, {}, currentGeneration),
    true,
  )
  assert.equal(sessionOf(peers.state().hosts[0], 's').title, 'new echo')
})

test('TLS 字段变更同样换新代际并关闭流；新探活才发布状态', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN })
  const first = peers.probeNow(id)
  calls[0].resolve(ok([sessionItem('s', 'stable')]))
  await first
  const generation = peers.captureGeneration(id)
  let closed = 0
  peers.trackStream(id, () => { closed += 1 })

  const stale = peers.probeNow(id)
  assert.equal(calls.length, 2)
  await peers.updateHost(id, { allowSelfSigned: true })
  assert.equal(closed, 1)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].host.tls.allowSelfSigned, true)
  const tlsGeneration = peers.captureGeneration(id)
  assert.notEqual(tlsGeneration, generation)
  assert.equal(peers.state().hosts[0].allowSelfSigned, true)

  calls[1].resolve(ok([sessionItem('ghost', 'ghost')]))
  await stale
  assert.equal(peers.hasSession(id, 'ghost'), false)
  assert.equal(sessionOf(peers.state().hosts[0], 's').title, 'stable')
  assert.equal(
    peers.applyLocalEcho(id, 'session/rename', { request: { sessionId: 's', title: 'stale echo' } }, {}, generation),
    false,
  )
  assert.equal(sessionOf(peers.state().hosts[0], 's').title, 'stable')

  const fresh = peers.probeNow(id)
  calls[2].resolve(ok([sessionItem('s', 'tls')]))
  await fresh
  assert.equal(sessionOf(peers.state().hosts[0], 's').title, 'tls')

  let closedAgain = 0
  peers.trackStream(id, () => { closedAgain += 1 })
  const staleCa = peers.probeNow(id)
  assert.equal(calls.length, 4)
  await peers.updateHost(id, { caFile: '/tmp/state-ca.pem' })
  assert.equal(closedAgain, 1)
  assert.equal(calls.length, 5)
  const caGeneration = peers.captureGeneration(id)
  assert.notEqual(caGeneration, tlsGeneration)

  calls[3].resolve(ok([sessionItem('ghost-ca', 'ghost-ca')]))
  await staleCa
  assert.equal(peers.hasSession(id, 'ghost-ca'), false)
  const freshCa = peers.probeNow(id)
  calls[4].resolve(ok([]))
  await freshCa
  const host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.deepEqual(host.workspaces, [])
})

test('/state 形状稳定且不泄露令牌与 Cookie，失败快照保留旧数据并截断错误', async (t) => {
  const token = 'state-secret-token'
  const cookie = 'dsh-auth=state-secret-cookie'
  const { peers, calls, logs, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, token, name: 'alpha' })
  const first = peers.probeNow(id)
  calls[0].resolve(ok([sessionItem('s', 'before')], {
    cookieRefreshed: true,
    cookie: { header: cookie, savedAt: 1 },
  }))
  await first

  const state = peers.state()
  assert.equal(state.ok, true)
  assert.equal(state.hosts.length, 1)
  let host = state.hosts[0]
  assert.deepEqual(
    Object.keys(host).sort(),
    [
      'allowSelfSigned',
      'code',
      'compatError',
      'enabled',
      'fetchedAt',
      'hasCookie',
      'hasToken',
      'hostId',
      'latencyMs',
      'message',
      'name',
      'order',
      'origin',
      'registryError',
      'stale',
      'status',
      'subagents',
      'workspaces',
    ].sort(),
  )
  assert.equal(host.hostId, id)
  assert.equal(host.name, 'alpha')
  assert.equal(host.enabled, true)
  assert.equal(host.hasToken, true)
  assert.equal(host.hasCookie, true)
  assert.equal(host.allowSelfSigned, false)
  assert.equal(host.status, 'online')
  assert.equal(host.stale, false)
  assert.equal(host.code, null)
  assert.equal(host.message, '')
  assert.equal(host.registryError, null)
  assert.equal(host.compatError, null)
  assert.deepEqual(host.subagents, [])
  assert.equal(sessionOf(host, 's').title, 'before')
  const fetchedAt = host.fetchedAt
  assert.ok(fetchedAt > 0)
  const serialized = JSON.stringify(state)
  assert.equal(serialized.includes(token), false)
  assert.equal(serialized.includes(cookie), false)
  assert.equal(serialized.includes('state-secret-cookie'), false)

  const second = peers.probeNow(id)
  calls[1].resolve(fail('unreachable', `boom-${'x'.repeat(400)}`, 7))
  await second
  host = peers.state().hosts[0]
  assert.equal(host.status, 'unreachable')
  assert.equal(host.code, 'unreachable')
  assert.equal(host.message.length, 300)
  assert.equal(host.message.startsWith('boom-'), true)
  assert.equal(host.latencyMs, 7)
  assert.equal(host.stale, true)
  assert.equal(host.fetchedAt, fetchedAt)
  assert.equal(host.hasCookie, true)
  assert.equal(sessionOf(host, 's').title, 'before')
  assert.equal(JSON.stringify(peers.state()).includes(token), false)
  assert.equal(JSON.stringify(peers.state()).includes('state-secret-cookie'), false)

  const third = peers.probeNow(id)
  calls[2].resolve(fail('auth-required', '令牌失效', 3))
  await third
  host = peers.state().hosts[0]
  assert.equal(host.status, 'auth-required')
  assert.equal(host.code, 'auth-required')
  assert.equal(host.hasCookie, false)
  assert.equal(host.stale, true)
  assert.equal(host.fetchedAt, fetchedAt)
  assert.equal(sessionOf(host, 's').title, 'before')
  assert.equal(logs.join('\n').includes(token), false)
  assert.equal(logs.join('\n').includes(cookie), false)
  assert.equal(logs.join('\n').includes('state-secret-cookie'), false)
})

test('load 只复用未过期的缓存快照，过期缓存回到未探活状态', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'host-state-cache-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const freshOrigin = 'https://fresh.invalid'
  const staleOrigin = 'https://stale.invalid'
  const freshId = hostIdFromOrigin(freshOrigin)
  const staleId = hostIdFromOrigin(staleOrigin)
  await writeRegistry({
    version: 1,
    hosts: [
      { origin: freshOrigin, name: 'fresh', enabled: true },
      { origin: staleOrigin, name: 'stale', enabled: true },
    ],
  })
  const cachedWorkspace = {
    id: `multihost:${freshId}:ws:/work/a`,
    name: 'a',
    cwd: '/work/a',
    workspaceId: null,
    sessions: [
      {
        id: `multihost:${freshId}:sess:s`,
        rawId: 's',
        title: 'cached',
        lastActivityAt: 5,
        running: false,
        blank: false,
        archived: false,
        pinned: false,
      },
    ],
  }
  const now = Date.now()
  await writeCache({
    hosts: {
      [freshId]: {
        status: 'online',
        code: null,
        message: '',
        latencyMs: 4,
        fetchedAt: now - 1000,
        workspaces: [cachedWorkspace],
        subagents: [],
      },
      [staleId]: {
        status: 'online',
        code: null,
        message: '',
        latencyMs: 9,
        fetchedAt: now - 25 * 60 * 60 * 1000,
        workspaces: [cachedWorkspace],
        subagents: [],
      },
    },
  })
  let probed = 0
  const peers = createPeers({
    config: { requestTimeoutMs: 1000, probeIntervalMs: 5000 },
    logger: { info() {}, warn() {} },
    probe() {
      probed += 1
      return new Promise(() => {})
    },
  })
  t.after(async () => {
    peers.stop()
    await new Promise((resolve) => setImmediate(resolve))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })

  await peers.load()
  const hosts = peers.state().hosts
  assert.equal(hosts.length, 2)
  const fresh = hosts.find((host) => host.hostId === freshId)
  const stale = hosts.find((host) => host.hostId === staleId)
  assert.equal(fresh.status, 'online')
  assert.equal(fresh.stale, true)
  assert.equal(fresh.latencyMs, 4)
  assert.equal(fresh.fetchedAt, now - 1000)
  assert.equal(sessionOf(fresh, 's').title, 'cached')
  assert.equal(stale.status, 'unreachable')
  assert.equal(stale.message, '尚未探活')
  assert.equal(stale.fetchedAt, 0)
  assert.equal(stale.stale, true)
  assert.equal(sessionOf(stale, 's'), null)
  assert.equal(probed, 0)
})

test('退避按失败次数递增，probeNow 重置失败计数，成功回到正常间隔', async (t) => {
  const { peers, calls, id } = await setup(t, {
    config: { requestTimeoutMs: 1000, probeIntervalMs: 1000 },
  })
  t.mock.method(Math, 'random', () => 0.5)
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  t.mock.timers.setTime(1_700_000_000_000)

  await peers.addHost({ origin: ORIGIN })
  assert.equal(calls.length, 1)
  const first = peers.probeNow(id)
  calls[0].resolve(fail('unreachable', 'down'))
  await first
  assert.equal(peers.state().hosts[0].status, 'unreachable')

  peers.start()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(999)
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1)
  assert.equal(calls.length, 2)

  calls[1].resolve(fail('unreachable', 'down'))
  await flushTurn()
  t.mock.timers.tick(499)
  assert.equal(calls.length, 2)

  const manual = peers.probeNow(id)
  assert.equal(calls.length, 3)
  calls[2].resolve(fail('unreachable', 'down'))
  await manual
  t.mock.timers.tick(501)
  assert.equal(calls.length, 3)
  t.mock.timers.tick(1000)
  assert.equal(calls.length, 4)

  const done = peers.probeNow(id)
  calls[3].resolve(ok())
  await done
  assert.equal(peers.state().hosts[0].status, 'online')
  t.mock.timers.tick(999)
  assert.equal(calls.length, 4)
  t.mock.timers.tick(1)
  assert.equal(calls.length, 5)
})

test('版本兼容探测只到成功一次，失败快照保留兼容错误，换配置后重新探测', async (t) => {
  const { peers, calls, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN })
  assert.equal(calls[0].options.checkCompat, true)
  const first = peers.probeNow(id)
  calls[0].resolve(ok([], { compatError: 'incompatible: catalog missing' }))
  await first
  let host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.equal(host.compatError, 'incompatible: catalog missing')

  const second = peers.probeNow(id)
  assert.equal(calls[1].options.checkCompat, true)
  calls[1].resolve(fail('unreachable', 'down'))
  await second
  host = peers.state().hosts[0]
  assert.equal(host.status, 'unreachable')
  assert.equal(host.stale, true)
  assert.equal(host.compatError, 'incompatible: catalog missing')

  const third = peers.probeNow(id)
  assert.equal(calls[2].options.checkCompat, true)
  calls[2].resolve(ok([], { compatError: null }))
  await third
  host = peers.state().hosts[0]
  assert.equal(host.status, 'online')
  assert.equal(host.compatError, null)

  const fourth = peers.probeNow(id)
  assert.equal(calls[3].options.checkCompat, false)
  calls[3].resolve(ok())
  await fourth
  assert.equal(peers.state().hosts[0].compatError, null)

  await peers.updateHost(id, { token: 'next' })
  assert.equal(calls.length, 5)
  assert.equal(calls[4].options.checkCompat, true)
  const fifth = peers.probeNow(id)
  calls[4].resolve(ok())
  await fifth
  assert.equal(peers.state().hosts[0].status, 'online')
})

test('workspace baseline 失败保留上次基线，同一错误只告警一次', async (t) => {
  const { peers, calls, logs, id } = await setup(t)
  await peers.addHost({ origin: ORIGIN, name: 'alpha', token: 'baseline-secret' })
  const baseline = {
    items: [{ workspaceId: 'ws-1', path: '/work/a', title: 'A', sessionIds: ['s1', 's2'] }],
    archivedSessionIds: ['s1'],
    pinnedSessionIds: ['s2'],
  }
  const items = [sessionItem('s1', 'archived'), sessionItem('s2', 'pinned')]
  const baselineWarn = (line) => line.includes('workspace baseline 读取失败')

  const first = peers.probeNow(id)
  calls[0].resolve(ok(items, { registry: baseline }))
  await first
  let host = peers.state().hosts[0]
  assert.equal(sessionOf(host, 's1').archived, true)
  assert.equal(sessionOf(host, 's2').pinned, true)
  assert.equal(host.registryError, null)
  assert.equal(logs.filter(baselineWarn).length, 0)

  const second = peers.probeNow(id)
  calls[1].resolve(ok(items, {
    registry: null,
    registryError: 'timeout: baseline',
    archiveError: 'timeout: baseline',
  }))
  await second
  host = peers.state().hosts[0]
  assert.equal(host.registryError, 'timeout: baseline')
  assert.equal(sessionOf(host, 's1').archived, true)
  assert.equal(sessionOf(host, 's2').pinned, true)
  assert.equal(logs.filter(baselineWarn).length, 1)

  const third = peers.probeNow(id)
  calls[2].resolve(ok(items, {
    registry: null,
    registryError: 'timeout: baseline',
    archiveError: 'timeout: baseline',
  }))
  await third
  host = peers.state().hosts[0]
  assert.equal(host.registryError, 'timeout: baseline')
  assert.equal(sessionOf(host, 's1').archived, true)
  assert.equal(logs.filter(baselineWarn).length, 1)

  const fourth = peers.probeNow(id)
  calls[3].resolve(ok(items, {
    registry: null,
    registryError: 'remote-error: another',
    archiveError: 'remote-error: another',
  }))
  await fourth
  host = peers.state().hosts[0]
  assert.equal(host.registryError, 'remote-error: another')
  assert.equal(logs.filter(baselineWarn).length, 2)

  const fifth = peers.probeNow(id)
  calls[4].resolve(ok(items, {
    registry: { items: baseline.items, archivedSessionIds: [], pinnedSessionIds: [] },
    registryError: null,
  }))
  await fifth
  host = peers.state().hosts[0]
  assert.equal(host.registryError, null)
  assert.equal(sessionOf(host, 's1').archived, false)
  assert.equal(sessionOf(host, 's2').pinned, false)
  assert.equal(logs.join('\n').includes('baseline-secret'), false)
})
