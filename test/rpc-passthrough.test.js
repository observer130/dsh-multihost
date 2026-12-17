/**
 * `/hosts/<id>/rpc` 的失败透传与成功回写：远端业务码（`remoteCode`）与
 * `RemoteError.details` 必须穿过宿主半到达客户端；成功写入要立刻回写快照，
 * 否则「归档所有会话」后侧栏要等下一轮探活才更新。
 *
 * 用 `test/support/mock-host.js` 的假远端走完整链路：
 * 临时 DSH_HOME 注册表 → 探活换 cookie → rpc → applyLocalEcho → `/state`。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { CODE } from '../lib/codes.js'
import { writeRegistry } from '../lib/config.js'
import { hostIdFromOrigin } from '../lib/identity.js'
import { createMockHost, sessionItem } from './support/mock-host.js'

function callRoute(route, method, url, body) {
  return new Promise((resolve, reject) => {
    const chunks = body === undefined ? null : [Buffer.from(JSON.stringify(body))]
    const headers = {
      host: '127.0.0.1:0',
      origin: 'http://127.0.0.1:0',
      ...(method === 'GET' ? {} : { 'x-dsh-multihost-action': '1', 'content-type': 'application/json' }),
    }
    const req = {
      method,
      url,
      headers,
      socket: { remoteAddress: '127.0.0.1' },
      on(event, fn) {
        if (event === 'data' && chunks) fn(chunks[0])
        if (event === 'end' && chunks) fn()
      },
      destroy() {},
    }
    const res = {
      statusCode: 0,
      body: '',
      setHeader() {},
      writeHead(code) {
        this.statusCode = code
      },
      end(chunk) {
        this.body = String(chunk ?? '')
        resolve(this)
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

function createApp() {
  const routes = []
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
      registerUpgrade() {
        return () => {}
      },
    },
    sessionController: {
      async list() {
        return { items: [] }
      },
    },
  }
  apply(ctx, { probeIntervalMs: 60000 })
  const hostsRoute = routes.find((route) => route.path === '/dsh-multihost/api/hosts' && route.kind === 'prefix')
  const stateRoute = routes.find((route) => route.path === '/dsh-multihost/api/state')
  assert.ok(hostsRoute, '没有注册 /hosts 前缀路由')
  assert.ok(stateRoute, '没有注册 /state 路由')
  const parse = (res) => JSON.parse(res.body)
  return {
    cleanups,
    post: (url, body) => callRoute(hostsRoute, 'POST', url, body ?? {}),
    get: (url) => callRoute(stateRoute, 'GET', url),
    parse,
    async waitForHost(id) {
      let last = null
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const res = await callRoute(stateRoute, 'GET', '/dsh-multihost/api/state')
        last = { status: res.statusCode, body: res.body }
        let state = null
        try {
          state = parse(res)
        } catch {
          /* 非 JSON：带原样响应体抛出 */
        }
        if (state?.hosts?.some((host) => host.hostId === id)) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`Host ${id} 未加载：${JSON.stringify(last)}`)
    },
  }
}

/** 起假远端、写临时注册表、启动插件并完成一次探活。 */
async function setupHost(t, options) {
  const home = mkdtempSync(join(tmpdir(), 'multihost-rpc-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const mock = await createMockHost(options)
  const id = hostIdFromOrigin(mock.origin)
  await writeRegistry({
    version: 1,
    hosts: [
      {
        id,
        name: 'mock',
        origin: mock.origin,
        order: 0,
        enabled: true,
        tls: { allowSelfSigned: false, caFile: null },
        token: mock.token,
        cookie: null,
      },
    ],
  })
  const app = createApp()
  t.after(async () => {
    for (const cleanup of app.cleanups) cleanup()
    await mock.close()
    await new Promise((resolve) => setTimeout(resolve, 30))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
  await app.waitForHost(id)
  const probed = await app.post(`/dsh-multihost/api/hosts/${id}/probe`, {})
  assert.equal(probed.statusCode, 200)
  assert.equal(app.parse(probed).hosts.find((host) => host.hostId === id)?.status, 'online')
  return { mock, id, ...app }
}

const archiveRequest = { endpoint: 'workspace/archiveAllSessions', args: { request: { workspaceId: 'ws-a' } } }
const rowsOf = (state) => state.hosts[0].workspaces[0].sessions.map((row) => [row.rawId, row.archived, row.pinned])

test('批量归档成功：响应回传，/state 立刻回写归档并清置顶', async (t) => {
  const { id, post, get, parse } = await setupHost(t, {
    items: [sessionItem({ id: 's1', title: 'one' }), sessionItem({ id: 's2', title: 'two' })],
    workspaces: [{ workspaceId: 'ws-a', path: '/work/a', title: 'alpha', sessionIds: ['s1', 's2'] }],
    archivedSessionIds: [],
    pinnedSessionIds: ['s1'],
    newlyArchivedSessionIds: ['s1', 's2'],
  })

  const before = parse(await get('/dsh-multihost/api/state'))
  assert.deepEqual(rowsOf(before), [
    ['s1', false, true],
    ['s2', false, false],
  ])

  const res = await post(`/dsh-multihost/api/hosts/${id}/rpc`, archiveRequest)
  assert.equal(res.statusCode, 200, res.body)
  const body = parse(res)
  assert.equal(body.ok, true)
  assert.deepEqual(body.value, { archivedSessionIds: [], newlyArchivedSessionIds: ['s1', 's2'] })

  // 回写立刻生效：不用等下一轮探活
  const after = parse(await get('/dsh-multihost/api/state'))
  assert.deepEqual(rowsOf(after), [
    ['s1', true, false],
    ['s2', true, false],
  ])
})

test('批量归档被拒：502 信封透传 remoteCode 与 details，且不改快照', async (t) => {
  const busy = {
    code: 'workspace/sessions-active',
    message: '2 个会话正在执行任务',
    details: { workspaceId: 'ws-a', sessions: ['s1', 's2'] },
  }
  const { id, post, get, parse, mock } = await setupHost(t, {
    archivedSessionIds: [],
    pinnedSessionIds: ['s1'],
    archiveAllError: busy,
  })

  const res = await post(`/dsh-multihost/api/hosts/${id}/rpc`, archiveRequest)
  assert.equal(res.statusCode, 502, res.body)
  const body = parse(res)
  assert.equal(body.ok, false)
  assert.equal(body.code, CODE.REMOTE_ERROR, '业务拒绝不冒充版本不兼容')
  assert.equal(body.remoteCode, 'workspace/sessions-active')
  assert.equal(body.message, busy.message)
  assert.deepEqual(body.details, busy.details)
  assert.equal(res.body.includes(mock.token), false, '响应里绝不能带令牌')

  // 拒绝时快照保持原样（s1 仍置顶、未归档）
  const rows = parse(await get('/dsh-multihost/api/state')).hosts[0].workspaces[0].sessions
  assert.deepEqual(
    rows.map((row) => [row.rawId, row.archived, row.pinned]),
    [
      ['s1', false, true],
      ['s2', false, false],
    ],
  )
})

const timelineEdit = {
  method: 'edit',
  payload: { sessionId: 's1', action: 'control', target: { kind: 'tree', tree: 't1' }, intent: 'pause' },
}

test('时间线 edit 转发：会话属于该 Host 才发远端 /timeline/edit，result 原样回传', async (t) => {
  const { id, post, parse, mock } = await setupHost(t, {
    items: [sessionItem({ id: 's1', title: 'one' }), sessionItem({ id: 's2', title: 'two' })],
  })
  const apiCallsBefore = mock.calls.api.length
  const res = await post(`/dsh-multihost/api/hosts/${id}/timeline`, timelineEdit)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(parse(res), { ok: true, result: { ok: true, value: { accepted: true } } })

  assert.equal(mock.calls.timeline.length, 1)
  const call = mock.calls.timeline[0]
  assert.equal(call.method, 'edit')
  assert.equal(call.badEnvelope, false)
  assert.deepEqual(call.payload, timelineEdit.payload)
  assert.equal(call.envelope.payload.args, undefined, '时间线通道 payload 不走 args')
  assert.equal(mock.calls.api.length, apiCallsBefore, '时间线写通道不该额外落到 /api')
  assert.equal(res.body.includes(mock.token), false, '响应里绝不能带令牌')
})

test('时间线 locale 转发：不需要 sessionId，payload 是语言字符串', async (t) => {
  const { id, post, parse, mock } = await setupHost(t, {})
  const res = await post(`/dsh-multihost/api/hosts/${id}/timeline`, { method: 'locale', payload: 'zh' })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(parse(res), { ok: true, result: { ok: true, value: { accepted: true } } })
  assert.deepEqual(mock.calls.timeline.map((call) => [call.method, call.payload]), [['locale', 'zh']])
})

test('时间线路由守卫：非法方法 / 畸形信封 / 会话不属于该 Host → 400 且不碰远端', async (t) => {
  const { id, post, parse, mock } = await setupHost(t, {})

  const cases = [
    [{ method: 'remove', payload: { sessionId: 's1' } }, /method/],
    [{ method: 'edit', payload: null }, /payload/],
    [{ method: 'edit', payload: {} }, /sessionId/],
    [{ method: 'locale', payload: '' }, /locale/],
    [{ method: 'edit', payload: { sessionId: 'not-on-this-host' } }, /不属于该 Host/],
  ]
  for (const [body, pattern] of cases) {
    const res = await post(`/dsh-multihost/api/hosts/${id}/timeline`, body)
    assert.equal(res.statusCode, 400, `${JSON.stringify(body)} → ${res.body}`)
    const parsed = parse(res)
    assert.equal(parsed.ok, false)
    assert.match(parsed.message, pattern)
  }
  assert.equal(mock.calls.timeline.length, 0, '守卫拒绝的请求不应发到远端')
})

test('时间线远端业务拒绝：HTTP 200 原样带回 { ok:false, error }', async (t) => {
  const error = { code: 'timeline/request-failed', message: 'session "s1" not found', details: { reason: 'x' } }
  const { id, post, parse } = await setupHost(t, { timelineError: error })
  const res = await post(`/dsh-multihost/api/hosts/${id}/timeline`, timelineEdit)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(parse(res), { ok: true, result: { ok: false, error } })
})

test('时间线 cookie 过期：自动换 cookie 重试一次，成功后正常回传', async (t) => {
  const { id, post, parse, mock } = await setupHost(t, {})
  mock.expireCookie()
  const res = await post(`/dsh-multihost/api/hosts/${id}/timeline`, timelineEdit)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(parse(res), { ok: true, result: { ok: true, value: { accepted: true } } })
  assert.equal(mock.calls.timeline.length, 1)
  assert.ok(mock.calls.connect >= 2, '应重新走过一次 /connect')
})

test('时间线远端 HTTP 失败 → 502 信封', async (t) => {
  const { id, post, parse } = await setupHost(t, { timelineStatus: 500 })
  const res = await post(`/dsh-multihost/api/hosts/${id}/timeline`, timelineEdit)
  assert.equal(res.statusCode, 502, res.body)
  const body = parse(res)
  assert.equal(body.ok, false)
  assert.equal(body.code, CODE.INCOMPATIBLE)
  assert.match(body.message, /HTTP 500/)
})
