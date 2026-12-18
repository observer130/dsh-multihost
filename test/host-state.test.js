import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readCache, readRegistry, writeCache, writeRegistry } from '../lib/config.js'
import { createHostStore } from '../lib/host-state.js'
import { createPeers } from '../lib/peers.js'

const id = 'h_00000001'

function baseHost(overrides = {}) {
  return {
    id,
    name: 'a',
    origin: 'https://a.invalid',
    order: 0,
    enabled: true,
    color: 'teal',
    tls: { allowSelfSigned: false, caFile: null },
    token: 'tok',
    cookie: null,
    ...overrides,
  }
}

function deferredProbe() {
  const calls = []
  function probe(host, options) {
    return new Promise((resolve) => {
      calls.push({ host, options, resolve })
    })
  }
  return { probe, calls }
}

async function setupPeers(t, { probe, config = {} } = {}) {
  const previous = process.env.DSH_HOME
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multihost-state-'))
  process.env.DSH_HOME = dir
  const warnings = []
  const peers = createPeers({
    config,
    logger: { info() {}, warn: (message) => warnings.push(message) },
    ...(probe ? { probe } : {}),
  })
  t.after(async () => {
    peers.stop()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(dir, { recursive: true, force: true })
  })
  return { peers, warnings, dir }
}

test('store：单条记录、停用访问控制、失效轮换代际并关闭流', () => {
  let clock = 1000
  const warnings = []
  const store = createHostStore({ now: () => clock, random: () => 0.5, onWarn: (message) => warnings.push(message) })
  const host = store.add(baseHost())
  assert.throws(() => store.add(baseHost()), /Host 记录已存在/)
  assert.equal(store.size(), 1)
  assert.equal(store.getHost(id), host)
  assert.equal(store.getEnabledHost(id), host)

  const generation = store.captureGeneration(id)
  assert.ok(generation)
  let closed = 0
  const untrack = store.trackStream(id, () => { closed += 1 })
  untrack()
  assert.equal(closed, 0)
  store.trackStream(id, () => { closed += 1 })
  store.trackStream(id, () => {
    closed += 1
    throw new Error('close failed')
  })
  store.invalidateProbe(id)
  assert.notEqual(store.captureGeneration(id), generation)
  assert.equal(closed, 2)
  assert.deepEqual(warnings, ['[multihost] 流关闭失败'])

  // 先造一轮失败计数和退避，再确认失效把两者一起清零。
  store.recordProbeFailure(id, {
    status: 'unreachable',
    code: 'unreachable',
    message: 'down',
    latencyMs: 1,
    probeIntervalMs: 1000,
  })
  assert.deepEqual(store.dueHosts(1999, 500), [])
  store.invalidateProbe(id)
  assert.equal(store.compatOf(id), null)
  assert.deepEqual(store.dueHosts(1999, 500), [host])

  const disable = store.prepareHostUpdate(id, { enabled: false })
  assert.equal(disable.changed, true)
  assert.equal(disable.shouldProbe, true)
  assert.equal(store.commitHostUpdate(id, disable), host)
  assert.equal(store.getEnabledHost(id), null)
  assert.equal(store.captureGeneration(id), null)
  let disabledClosed = 0
  store.trackStream(id, () => { disabledClosed += 1 })
  assert.equal(disabledClosed, 1)
  assert.deepEqual(store.dueHosts(99999, 500), [])

  const enable = store.prepareHostUpdate(id, { enabled: true })
  assert.equal(enable.changed, true)
  assert.equal(enable.shouldProbe, true)
  store.commitHostUpdate(id, enable)
  assert.equal(store.getEnabledHost(id), host)
  assert.ok(store.captureGeneration(id))

  let allClosed = 0
  store.trackStream(id, () => { allClosed += 1 })
  store.invalidateAllProbes()
  assert.equal(allClosed, 1)
  assert.equal(store.getEnabledHost(id), host)

  let removedClosed = 0
  store.trackStream(id, () => { removedClosed += 1 })
  assert.equal(store.remove(id), true)
  assert.equal(removedClosed, 1)
  assert.equal(store.has(id), false)
  assert.equal(store.getHost(id), null)
  assert.equal(store.remove(id), false)
})

test('store：配置替换只在令牌/TLS/启停变化时失效，写盘期间刷新的 Cookie 按令牌是否变化合并', () => {
  const store = createHostStore({ now: () => 1000, random: () => 0.5 })
  const host = store.add(baseHost({ token: 'old' }))
  host.cookie = { header: 'old-cookie' }
  const generation = store.captureGeneration(id)
  let closed = 0
  store.trackStream(id, () => { closed += 1 })
  store.recordProbeSuccess(id, {
    items: [],
    latencyMs: 2,
    probeIntervalMs: 1000,
    compatError: 'compat-bad',
  })
  assert.equal(store.compatOf(id), 'compat-bad')

  const rename = store.prepareHostUpdate(id, { name: '  renamed  ' })
  assert.equal(rename.changed, false)
  assert.equal(rename.tokenChanged, false)
  assert.equal(rename.shouldProbe, false)
  // 模拟写盘期间探活刷新了 Cookie：提交时应保留新值。
  host.cookie = { header: 'refreshed' }
  assert.equal(store.commitHostUpdate(id, rename), host)
  assert.equal(host.name, 'renamed')
  assert.deepEqual(host.cookie, { header: 'refreshed' })
  assert.equal(store.captureGeneration(id), generation)
  assert.equal(closed, 0)
  assert.equal(store.compatOf(id), 'compat-bad')

  const reorder = store.prepareHostUpdate(id, { order: 4 })
  assert.equal(reorder.changed, false)
  store.commitHostUpdate(id, reorder)
  assert.equal(host.order, 4)

  const token = store.prepareHostUpdate(id, { token: 'new' })
  assert.equal(token.tokenChanged, true)
  assert.equal(token.changed, true)
  assert.equal(token.shouldProbe, true)
  assert.equal(token.next.cookie, null)
  host.cookie = { header: 'refreshed-again' }
  store.commitHostUpdate(id, token)
  assert.equal(host.token, 'new')
  assert.equal(host.cookie, null)
  assert.notEqual(store.captureGeneration(id), generation)
  assert.equal(closed, 1)
  assert.equal(store.compatOf(id), null)

  const tls = store.prepareHostUpdate(id, { allowSelfSigned: true, caFile: '  /tmp/ca.pem ' })
  assert.equal(tls.changed, true)
  assert.equal(tls.next.tls.allowSelfSigned, true)
  assert.equal(tls.next.tls.caFile, '/tmp/ca.pem')
  assert.equal(host.tls.allowSelfSigned, false)
  store.commitHostUpdate(id, tls)
  assert.equal(host.tls.allowSelfSigned, true)
  assert.equal(host.tls.caFile, '/tmp/ca.pem')

  assert.equal(store.prepareHostUpdate('missing', { name: 'x' }), null)
  assert.equal(store.commitHostUpdate('missing', token), null)
})

test('store：setCookie 只接受当前代际的写入', () => {
  const store = createHostStore()
  const host = store.add(baseHost())
  const generation = store.captureGeneration(id)
  assert.equal(store.setCookie(id, { header: 'fresh' }, generation), true)
  assert.deepEqual(host.cookie, { header: 'fresh' })
  assert.equal(store.setCookie(id, { header: 'stale' }, Symbol('old')), false)
  assert.deepEqual(host.cookie, { header: 'fresh' })
  assert.equal(store.setCookie('missing', { header: 'x' }, generation), false)

  store.invalidateProbe(id)
  assert.equal(store.setCookie(id, { header: 'stale' }, generation), false)
  assert.deepEqual(host.cookie, { header: 'fresh' })
  assert.equal(store.setCookie(id, null, store.captureGeneration(id)), true)
  assert.equal(host.cookie, null)
  assert.equal(store.setCookie(id, { header: 'x' }, null), false)
})

test('store：探活成功与失败转换、退避、兼容状态、归档诊断去重与快照保留', () => {
  let clock = 1000
  const store = createHostStore({ now: () => clock, random: () => 0.5 })
  const host = store.add(baseHost())
  const items = [
    { sessionId: 's1', cwd: '/p', title: 'one', updatedAt: 10 },
    { sessionId: 'sub1', origin: 'subagent', parentSessionId: 's1', cwd: '/p', title: 'sub', updatedAt: 11 },
  ]
  const registry = {
    items: [{ workspaceId: 'w1', path: '/p', title: 'proj', sessionIds: ['s1'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }

  let outcome = store.recordProbeSuccess(id, {
    items,
    latencyMs: 5,
    registry,
    registryError: null,
    compatError: 'compat-bad',
    archiveError: null,
    probeIntervalMs: 5000,
  })
  assert.deepEqual(outcome, { archiveWarning: null })
  let snap = store.snapshotOf(id)
  assert.equal(snap.status, 'online')
  assert.equal(snap.stale, false)
  assert.equal(snap.fetchedAt, 1000)
  assert.equal(snap.compatError, 'compat-bad')
  assert.equal(snap.registryError, null)
  assert.equal(store.compatOf(id), 'compat-bad')
  assert.equal(snap.workspaces.length, 1)
  assert.equal(snap.workspaces[0].name, 'proj')
  assert.equal(snap.subagents[0].rawId, 'sub1')
  assert.equal(store.hasSession(id, 's1'), true)
  assert.equal(store.hasSession(id, 'sub1'), true)
  assert.equal(store.hasSession(id, 'missing'), false)
  assert.equal(store.hasSession('missing', 's1'), false)

  const workspaces = snap.workspaces
  const subagents = snap.subagents
  clock = 2000
  store.recordProbeFailure(id, {
    status: 'offline',
    code: 'unreachable',
    message: 'down',
    latencyMs: 9,
    probeIntervalMs: 5000,
  })
  snap = store.snapshotOf(id)
  assert.equal(snap.status, 'offline')
  assert.equal(snap.code, 'unreachable')
  assert.equal(snap.message, 'down')
  assert.equal(snap.stale, true)
  assert.equal(snap.fetchedAt, 1000)
  assert.equal(snap.workspaces, workspaces)
  assert.equal(snap.subagents, subagents)
  assert.equal(snap.compatError, 'compat-bad')
  assert.equal(snap.registryError, null)
  assert.equal(store.hasSession(id, 's1'), true)

  // 失败退避：第 1 次 base=5000，第 2 次 base=10000；resetFailures 后重新从第 1 次起算。
  assert.deepEqual(store.dueHosts(6999, 500), [])
  clock = 3000
  store.recordProbeFailure(id, {
    status: 'offline',
    code: 'unreachable',
    message: 'down',
    latencyMs: 9,
    probeIntervalMs: 5000,
  })
  assert.deepEqual(store.dueHosts(12999, 500), [])
  store.resetFailures(id)
  clock = 13000
  store.recordProbeFailure(id, {
    status: 'offline',
    code: 'unreachable',
    message: 'down',
    latencyMs: 9,
    probeIntervalMs: 5000,
  })
  assert.deepEqual(store.dueHosts(17999, 500), [])
  assert.deepEqual(store.dueHosts(18000, 500), [host])

  // 归档基线读失败：同一错误只提示一次；换了错误或成功读到基线后重新提示。
  clock = 20000
  outcome = store.recordProbeSuccess(id, {
    items,
    latencyMs: 1,
    registry: null,
    registryError: 'baseline-down',
    archiveError: 'baseline-down',
    compatError: null,
    probeIntervalMs: 5000,
  })
  assert.equal(outcome.archiveWarning, 'baseline-down')
  assert.equal(store.compatOf(id), 'ok')
  snap = store.snapshotOf(id)
  assert.equal(snap.registryError, 'baseline-down')
  assert.equal(snap.compatError, null)
  assert.equal(snap.workspaces.length, 1)

  outcome = store.recordProbeSuccess(id, {
    items,
    latencyMs: 1,
    registry: null,
    registryError: 'baseline-down',
    archiveError: 'baseline-down',
    compatError: null,
    probeIntervalMs: 5000,
  })
  assert.equal(outcome.archiveWarning, null)

  outcome = store.recordProbeSuccess(id, {
    items,
    latencyMs: 1,
    registry: null,
    registryError: 'other',
    archiveError: 'other',
    compatError: null,
    probeIntervalMs: 5000,
  })
  assert.equal(outcome.archiveWarning, 'other')

  outcome = store.recordProbeSuccess(id, {
    items,
    latencyMs: 1,
    registry,
    registryError: null,
    archiveError: 'other',
    compatError: null,
    probeIntervalMs: 5000,
  })
  assert.equal(outcome.archiveWarning, null)
  assert.equal(store.snapshotOf(id).registryError, null)
  outcome = store.recordProbeSuccess(id, {
    items,
    latencyMs: 1,
    registry: null,
    registryError: 'other',
    archiveError: 'other',
    compatError: null,
    probeIntervalMs: 5000,
  })
  assert.equal(outcome.archiveWarning, 'other')

  // compat 已 ok 时，普通失败不携带旧兼容错误；已有兼容错误时失败保留它。
  clock = 21000
  store.recordProbeFailure(id, {
    status: 'offline',
    code: 'unreachable',
    message: 'down',
    latencyMs: 9,
    probeIntervalMs: 5000,
  })
  assert.equal(store.snapshotOf(id).compatError, null)
  store.recordProbeSuccess(id, {
    items,
    latencyMs: 1,
    registry,
    compatError: 'compat-bad',
    probeIntervalMs: 5000,
  })
  assert.equal(store.snapshotOf(id).compatError, 'compat-bad')
  store.recordProbeFailure(id, {
    status: 'offline',
    code: 'unreachable',
    message: 'down',
    latencyMs: 9,
    probeIntervalMs: 5000,
  })
  assert.equal(store.snapshotOf(id).compatError, 'compat-bad')

  assert.equal(store.recordProbeSuccess('missing', {
    items,
    latencyMs: 1,
    probeIntervalMs: 5000,
  }), null)
  assert.equal(store.recordProbeFailure('missing', {
    status: 'offline',
    code: 'unreachable',
    message: 'down',
    latencyMs: 1,
    probeIntervalMs: 5000,
  }), undefined)
})

test('store：本地回显只改工作区快照并递增 revision，无变化返回 false', () => {
  let clock = 1000
  const store = createHostStore({ now: () => clock, random: () => 0.5 })
  store.add(baseHost())
  assert.equal(store.applyLocalEcho(id, {
    endpoint: 'session/rename',
    args: { request: { sessionId: 's1', title: 'x' } },
    value: {},
  }), false)

  const items = [{ sessionId: 's1', cwd: '/p', title: 'one', updatedAt: 10 }]
  const registry = {
    items: [{ workspaceId: 'w1', path: '/p', title: 'proj', sessionIds: ['s1'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  store.recordProbeSuccess(id, { items, latencyMs: 1, registry, probeIntervalMs: 5000 })
  const before = store.snapshotOf(id)
  assert.equal(store.revisionOf(id), 0)
  clock = 3000
  assert.equal(store.applyLocalEcho(id, {
    endpoint: 'session/rename',
    args: { request: { sessionId: 's1', title: 'renamed' } },
    value: {},
  }), true)
  const after = store.snapshotOf(id)
  assert.notEqual(after, before)
  assert.equal(after.workspaces[0].sessions[0].title, 'renamed')
  assert.equal(after.fetchedAt, 3000)
  assert.equal(after.status, 'online')
  assert.equal(store.revisionOf(id), 1)

  assert.equal(store.applyLocalEcho(id, {
    endpoint: 'session/rename',
    args: { request: { sessionId: 's1', title: 'renamed' } },
    value: {},
  }), false)
  assert.equal(store.revisionOf(id), 1)
  assert.equal(store.applyLocalEcho(id, { endpoint: 'unknown', args: {}, value: {} }), false)
  assert.equal(store.revisionOf(id), 1)
  assert.equal(store.applyLocalEcho('missing', {
    endpoint: 'session/rename',
    args: { request: { sessionId: 's1', title: 'x' } },
    value: {},
  }), false)

  store.remove(id)
  assert.equal(store.applyLocalEcho(id, { endpoint: 'unknown', args: {}, value: {} }), false)
})

test('store：同代际只有一个在途探活，失效后旧在途不会清掉新代际的 pending', async () => {
  const store = createHostStore()
  store.add(baseHost())
  const entries = []
  let releaseFirst
  const first = store.beginProbe(id, (entry) => {
    entries.push(entry)
    return new Promise((resolve) => { releaseFirst = resolve })
  })
  const same = store.beginProbe(id, () => {
    throw new Error('不应重复启动')
  })
  assert.equal(same, first)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].generation, store.captureGeneration(id))
  assert.equal(entries[0].revision, 0)

  store.invalidateProbe(id)
  assert.notEqual(store.captureGeneration(id), entries[0].generation)
  let releaseSecond
  const second = store.beginProbe(id, (entry) => {
    entries.push(entry)
    return new Promise((resolve) => { releaseSecond = resolve })
  })
  assert.notEqual(second, first)
  assert.equal(entries.length, 2)
  assert.notEqual(entries[1].generation, entries[0].generation)
  assert.equal(store.beginProbe(id, () => {
    throw new Error('新代际在途时不应重复启动')
  }), second)

  releaseFirst()
  await first
  assert.equal(store.beginProbe(id, () => {
    throw new Error('仍应复用新代际 pending')
  }), second)
  releaseSecond()
  await second
  assert.equal(store.beginProbe('missing', () => {
    throw new Error('记录不存在时不应启动')
  }), undefined)
})

test('createPeers：配置写盘、探活回写、令牌/停用失效与删除（临时目录 + 假探针）', async (t) => {
  const { probe, calls } = deferredProbe()
  const { peers, warnings } = await setupPeers(t, {
    probe,
    config: { probeIntervalMs: 5000, requestTimeoutMs: 1234 },
  })

  const added = await peers.addHost({ origin: 'https://a.invalid', name: ' A ', token: 'tok' })
  const hostId = added.hostId
  assert.equal(peers.hostCount(), 1)
  assert.equal(added.name, 'A')
  assert.equal(added.hasToken, true)
  assert.equal(added.hasCookie, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].host.id, hostId)
  assert.equal(calls[0].host.token, 'tok')
  assert.deepEqual(calls[0].options, { timeoutMs: 1234, checkCompat: true })
  assert.equal((await readRegistry()).hosts[0].name, 'A')
  await assert.rejects(peers.addHost({ origin: 'https://a.invalid' }), { code: 'duplicate' })
  assert.equal(calls.length, 1)

  const items = [
    { sessionId: 's1', cwd: '/p', title: 'one', updatedAt: 10 },
    { sessionId: 'sub1', origin: 'subagent', parentSessionId: 's1', cwd: '/p', title: 'sub', updatedAt: 11 },
  ]
  const registry = {
    items: [{ workspaceId: 'w1', path: '/p', title: 'proj', sessionIds: ['s1'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  calls[0].resolve({
    ok: true,
    status: 'online',
    code: null,
    message: '',
    latencyMs: 3,
    items,
    registry,
    cookie: { header: 'fresh-cookie', savedAt: 5 },
    cookieRefreshed: true,
    archiveError: null,
    registryError: null,
    compatError: null,
  })
  let st = await peers.probeNow(hostId)
  assert.equal(calls.length, 1)
  let row = st.hosts[0]
  assert.equal(row.status, 'online')
  assert.equal(row.stale, false)
  assert.equal(row.hasCookie, true)
  assert.equal(row.workspaces.length, 1)
  assert.equal(row.subagents[0].rawId, 'sub1')
  assert.equal(row.registryError, null)
  assert.equal(row.compatError, null)
  assert.equal((await readRegistry()).hosts[0].cookie.header, 'fresh-cookie')
  const fetchedAt = row.fetchedAt

  const generation = peers.captureGeneration(hostId)
  let closed = 0
  peers.trackStream(hostId, () => { closed += 1 })
  assert.equal(peers.getEnabledHost(hostId).id, hostId)

  const failing = peers.probeNow(hostId)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].options, { timeoutMs: 1234, checkCompat: false })
  calls[1].resolve({
    ok: false,
    status: 'unreachable',
    code: 'unreachable',
    message: 'private detail '.repeat(30),
    latencyMs: 7,
  })
  st = await failing
  row = st.hosts[0]
  assert.equal(row.status, 'unreachable')
  assert.equal(row.stale, true)
  assert.equal(row.code, 'unreachable')
  assert.equal(row.message.length, 300)
  assert.equal(row.fetchedAt, fetchedAt)
  assert.equal(row.workspaces.length, 1)
  assert.equal(row.subagents[0].rawId, 'sub1')
  assert.ok(warnings.some((message) => message.includes('探活失败')))

  // 换令牌：清 Cookie、轮换代际、关闭旧流，并触发一次带深探测的新探活。
  const updated = await peers.updateHost(hostId, { token: 'new-token' })
  assert.equal(updated.hasCookie, false)
  assert.equal(peers.getHost(hostId).cookie, null)
  assert.equal(closed, 1)
  assert.notEqual(peers.captureGeneration(hostId), generation)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].options, { timeoutMs: 1234, checkCompat: true })
  assert.equal(peers.applyLocalEcho(hostId, 'session/rename', {
    request: { sessionId: 's1', title: 'stale' },
  }, {}, generation), false)
  assert.equal(peers.setHostCookie(hostId, { header: 'stale' }, generation), false)
  const liveGeneration = peers.captureGeneration(hostId)
  assert.equal(peers.setHostCookie(hostId, { header: 'via-store' }, liveGeneration), true)
  assert.equal(peers.getHost(hostId).cookie.header, 'via-store')

  calls[2].resolve({
    ok: true,
    status: 'online',
    code: null,
    message: '',
    latencyMs: 2,
    items,
    registry,
    cookieRefreshed: false,
  })
  await peers.probeNow(hostId)
  assert.equal(peers.state().hosts[0].status, 'online')
  assert.equal(peers.applyLocalEcho(hostId, 'session/rename', {
    request: { sessionId: 's1', title: 'renamed' },
  }, {}), true)
  assert.equal(peers.state().hosts[0].workspaces[0].sessions[0].title, 'renamed')

  // 停用：状态显示 disabled、门禁关闭、不再探活，但快照与配置仍保留。
  const disabled = await peers.updateHost(hostId, { enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal(peers.getEnabledHost(hostId), null)
  assert.equal(peers.captureGeneration(hostId), null)
  assert.equal(calls.length, 3)
  let disabledClosed = 0
  peers.trackStream(hostId, () => { disabledClosed += 1 })
  assert.equal(disabledClosed, 1)
  st = await peers.probeNow(hostId)
  assert.equal(calls.length, 3)
  assert.equal(st.hosts[0].status, 'disabled')
  assert.equal(st.hosts[0].workspaces[0].sessions[0].title, 'renamed')
  assert.equal(peers.getHost(hostId).enabled, false)

  assert.equal(await peers.removeHost(hostId), true)
  assert.equal(peers.hostCount(), 0)
  assert.equal(peers.getHost(hostId), null)
  assert.equal(peers.captureGeneration(hostId), null)
  assert.deepEqual(peers.state().hosts, [])
  assert.deepEqual((await readRegistry()).hosts, [])
  assert.equal(await peers.removeHost(hostId), false)
})

test('createPeers：探活 AUTH_REQUIRED 通过 store 清空 Cookie 并落盘', async (t) => {
  const { probe, calls } = deferredProbe()
  const { peers } = await setupPeers(t, {
    probe,
    config: { probeIntervalMs: 5000, requestTimeoutMs: 1000 },
  })
  const { hostId } = await peers.addHost({ origin: 'https://auth.invalid', token: 'tok' })
  calls[0].resolve({
    ok: true,
    status: 'online',
    code: null,
    message: '',
    latencyMs: 1,
    items: [],
    registry: null,
    cookieRefreshed: true,
    cookie: { header: 'good' },
  })
  await peers.probeNow(hostId)
  assert.equal(peers.getHost(hostId).cookie.header, 'good')
  assert.equal((await readRegistry()).hosts[0].cookie.header, 'good')

  const auth = peers.probeNow(hostId)
  calls[1].resolve({
    ok: false,
    status: 'auth-required',
    code: 'auth-required',
    message: 'expired',
    latencyMs: 1,
  })
  await auth
  assert.equal(peers.getHost(hostId).cookie, null)
  assert.equal((await readRegistry()).hosts[0].cookie ?? null, null)
})

test('createPeers：load 恢复新鲜缓存快照，过期缓存保持未探活状态', async (t) => {
  const { probe, calls } = deferredProbe()
  const { peers } = await setupPeers(t, { probe, config: {} })
  const freshId = 'h_00000001'
  const staleId = 'h_00000002'
  await writeRegistry({
    version: 1,
    hosts: [
      {
        id: freshId,
        name: 'fresh',
        origin: 'https://fresh.invalid',
        order: 1,
        enabled: true,
        tls: { allowSelfSigned: false, caFile: null },
        token: '',
        cookie: null,
      },
      {
        id: staleId,
        name: 'stale',
        origin: 'https://stale.invalid',
        order: 0,
        enabled: true,
        tls: { allowSelfSigned: false, caFile: null },
        token: '',
        cookie: null,
      },
    ],
  })
  await writeCache({
    hosts: {
      [freshId]: {
        status: 'online',
        code: null,
        message: '',
        latencyMs: 4,
        fetchedAt: Date.now(),
        workspaces: [{ workspaceId: 'w1', name: 'p', cwd: '/p', sessions: [] }],
        subagents: [{ id: 'multihost:h_00000001:session:sub', rawId: 'sub' }],
      },
      [staleId]: {
        status: 'online',
        code: null,
        message: '',
        latencyMs: 4,
        fetchedAt: Date.now() - 25 * 60 * 60 * 1000,
        workspaces: [],
        subagents: [],
      },
    },
  })
  await peers.load()
  const hosts = peers.state().hosts
  assert.equal(hosts.length, 2)
  assert.equal(hosts[0].hostId, staleId)
  assert.equal(hosts[0].status, 'unreachable')
  assert.equal(hosts[0].message, '尚未探活')
  assert.equal(hosts[0].stale, true)
  assert.equal(hosts[0].fetchedAt, 0)
  assert.equal(hosts[1].hostId, freshId)
  assert.equal(hosts[1].status, 'online')
  assert.equal(hosts[1].stale, true)
  assert.equal(hosts[1].workspaces.length, 1)
  assert.equal(hosts[1].subagents[0].rawId, 'sub')
  assert.equal(calls.length, 0)
  assert.deepEqual((await readCache()).hosts[freshId].workspaces.length, 1)
})
