import test from 'node:test'
import assert from 'node:assert/strict'

import { applyEchoToWorkspaces } from '../lib/host-state.js'
import { groupSessions, remoteSessionId } from '../lib/identity.js'
import { buildFollowArgs } from '../lib/follow.js'
import { applyDeferredSeen, buildReadonlyRequest, buildSearchRequest } from '../lib/readonly.js'
import { probeHost } from '../lib/probe.js'
import { readRawPage } from '../lib/remote.js'
import { createMockHost, sessionItem } from './support/mock-host.js'

test('只读流桥：工作树/终端名册/提问等待的线形参数', () => {
  assert.deepEqual(
    buildReadonlyRequest(new URLSearchParams('endpoint=worktreeUi/follow&sessionId=multihost:h_1:sess:s1')),
    { endpoint: 'worktreeUi/follow', payload: { sessionId: 's1' } },
  )
  assert.deepEqual(
    buildReadonlyRequest(new URLSearchParams('endpoint=terminal/watch&sessionId=s1')),
    { endpoint: 'terminal/watch', payload: { sessionId: 's1' } },
  )
  assert.deepEqual(
    buildReadonlyRequest(new URLSearchParams('endpoint=userQuestions/attachWait&sessionId=s1&callId=call-1')),
    { endpoint: 'userQuestions/attachWait', payload: { agentId: 's1', callId: 'call-1' } },
  )
  assert.deepEqual(
    buildReadonlyRequest(new URLSearchParams('endpoint=userQuestions/watchTimeout&sessionId=s1&id=t-1')),
    { endpoint: 'userQuestions/watchTimeout', payload: { agentId: 's1', id: 't-1' } },
  )
})

test('只读流桥：拒绝白名单外端点与缺参请求', () => {
  for (const query of [
    '',
    'endpoint=terminal/attach&sessionId=s1',
    'endpoint=worktreeUi/follow',
    'endpoint=worktreeUi/follow&sessionId=%3Cscript%3E',
    'endpoint=userQuestions/attachWait&sessionId=s1',
    'endpoint=userQuestions/watchTimeout&sessionId=s1',
    'endpoint=session/searchStream&query=',
    'endpoint=session/searchStream&query=x&archived=bogus',
    'endpoint=session/searchStream&query=x&seen=not-json',
    'endpoint=session/searchStream&query=x&seen=%5B%22a%2Cb%22%5D',
  ]) {
    assert.equal(buildReadonlyRequest(new URLSearchParams(query)), null, query)
  }
})

test('内容搜索请求：透传联合选项，seen 是裸会话 id 数组', () => {
  const seen = encodeURIComponent(JSON.stringify(['s1', 's2']))
  const request = buildSearchRequest(new URLSearchParams(
    `query=hello&archived=include&expanded=1&continuation=1&seen=${seen}`,
  ))
  assert.deepEqual(request, {
    query: 'hello',
    archived: 'include',
    expanded: true,
    continuation: true,
    seen: ['s1', 's2'],
  })
  assert.deepEqual(buildSearchRequest(new URLSearchParams('query=world')), { query: 'world' })
  assert.deepEqual(buildSearchRequest(new URLSearchParams('query=x&archived=only&expanded=0')), {
    query: 'x',
    archived: 'only',
  })
  assert.equal(buildSearchRequest(new URLSearchParams('query=x&archived=bogus')), null)
})

test('内容搜索 seen 可延后到 WS 消息补发', () => {
  const request = buildReadonlyRequest(new URLSearchParams(
    'endpoint=session/searchStream&query=hello&seen=deferred',
  ))
  assert.deepEqual(request, {
    endpoint: 'session/searchStream',
    payload: { request: { query: 'hello' } },
    deferred: 'seen',
  })
  assert.deepEqual(
    applyDeferredSeen(request, { type: 'seen', seen: ['s1', 's2'] }),
    { endpoint: 'session/searchStream', payload: { request: { query: 'hello', seen: ['s1', 's2'] } } },
  )
  assert.equal(applyDeferredSeen(request, { type: 'seen', seen: ['bad,id'] }), null)
  assert.equal(applyDeferredSeen(request, { type: 'seen', seen: 'not-an-array' }), null)
  assert.equal(applyDeferredSeen(request, { type: 'other', seen: [] }), null)
})

test('session/follow 桥保留 activate/assistantStream 等选项', () => {
  const params = new URLSearchParams('sessionId=s1&activate=1&assistantStream=1&maxMessages=50')
  params.set('turnWindow', JSON.stringify({ minMessages: 10, minTurns: 2 }))
  assert.deepEqual(buildFollowArgs(params), {
    request: {
      address: { kind: 'session', sessionId: 's1' },
      activate: true,
      assistantStream: true,
      maxMessages: 50,
      turnWindow: { minMessages: 10, minTurns: 2 },
    },
  })
  // 非法 turnWindow / maxMessages 不静默放过
  assert.equal(buildFollowArgs(new URLSearchParams('sessionId=s1&turnWindow=not-json')), null)
  assert.equal(buildFollowArgs(new URLSearchParams('sessionId=s1&turnWindow=%7B%22minMessages%22%3A0%2C%22minTurns%22%3A1%7D')), null)
})

test('groupSessions：带出默认环境、会话 cwd 与行级投影值', () => {
  const items = [
    {
      sessionId: 's1',
      cwd: '/work/a',
      updatedAt: 5,
      running: false,
      projections: {
        values: {
          title: '会话一',
          agentPreset: 'standard',
          sessionWorktree: { branch: 'feat/x' },
        },
      },
    },
  ]
  const registry = {
    items: [
      {
        workspaceId: 'ws-a',
        path: '/work/a',
        title: '项目 a',
        sessionIds: ['s1'],
        defaultEnvironmentId: 'env-a',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
    environments: [
      {
        environmentId: 'env-a',
        resources: [
          { kind: 'dir', path: '/work/a' },
          { kind: 'dir', path: '/work/a/docs' },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  const [group] = groupSessions('h_1', items, registry)
  assert.equal(group.defaultEnvironmentId, 'env-a')
  assert.deepEqual(group.environment.resources, [
    { kind: 'dir', path: '/work/a' },
    { kind: 'dir', path: '/work/a/docs' },
  ])
  assert.equal(group.updatedAt, '2026-01-02T00:00:00.000Z')
  assert.equal(group.sessions[0].cwd, '/work/a')
  assert.equal(group.sessions[0].projectionValues.sessionWorktree.branch, 'feat/x')

  // 老形态（无 environments）不崩，也不伪造环境
  const legacy = groupSessions('h_1', items, { items: [{ workspaceId: 'ws-a', path: '/work/a', sessionIds: ['s1'] }] })
  assert.equal(legacy[0].environment, undefined)
  assert.equal(legacy[0].defaultEnvironmentId, undefined)
})

test('本地回显：workspace/updateEnvironment 更新主目录与资源列表', () => {
  const workspaces = [
    {
      id: 'multihost:h_1:ws:ws-a',
      workspaceId: 'ws-a',
      name: 'A',
      cwd: '/work/a',
      defaultEnvironmentId: 'env-a',
      environment: {
        environmentId: 'env-a',
        resources: [{ kind: 'dir', path: '/work/a' }],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      sessions: [],
    },
  ]
  const next = applyEchoToWorkspaces({
    hostId: 'h_1',
    workspaces,
    endpoint: 'workspace/updateEnvironment',
    args: { request: { environmentId: 'env-a' } },
    value: {
      environment: {
        environmentId: 'env-a',
        resources: [
          { kind: 'dir', path: '/work/b' },
          { kind: 'dir', path: '/work/c' },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
    },
  })
  assert.ok(next)
  assert.equal(next[0].cwd, '/work/b')
  assert.deepEqual(next[0].environment.resources.map((resource) => resource.path), ['/work/b', '/work/c'])
  assert.equal(next[0].environment.updatedAt, '2026-01-03T00:00:00.000Z')

  const created = applyEchoToWorkspaces({
    hostId: 'h_1',
    workspaces,
    endpoint: 'workspace/create',
    args: { request: { path: '/work/new' } },
    value: {
      workspace: {
        workspaceId: 'ws-new',
        path: '/work/new',
        title: 'new',
        defaultEnvironmentId: 'env-new',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
      created: true,
    },
  })
  assert.ok(created)
  assert.equal(created[0].defaultEnvironmentId, 'env-new')
  assert.deepEqual(created[0].environment.resources, [{ kind: 'dir', path: '/work/new' }])
})

test('session/projections 联合返回：迁移中与缺失仍可读事件页', async (t) => {
  for (const mode of ['migration', 'null']) {
    const mock = await createMockHost({ projectionsMode: mode })
    t.after(() => mock.close())
    const probed = await probeHost(mock.host(), { timeoutMs: 3000 })
    assert.equal(probed.ok, true, probed.message)
    const page = await readRawPage(mock.host({ cookie: probed.cookie }), 's1', 50)
    assert.equal(page.ok, true, `${mode}: ${page.message}`)
    assert.equal(page.records.length, 50)
    assert.equal(page.firstSeq, 71, `${mode}: session/events 自己按日志末端取页`)
    assert.equal(page.throughSeq, 120, `${mode}: 以 session/events 返回的 cursor 为准`)
    if (mode === 'migration') {
      assert.deepEqual(page.values, { sessionId: 's1', title: '远端会话' }, '迁移中可带缓存投影提示')
    } else {
      assert.equal(page.values, null)
    }
    assert.equal(mock.calls.api.at(-1).endpoint, 'session/events', '不能再请求已移除的 session/page')
  }
})

test('baseline 环境进入探活 registry 与 /state 形状', async (t) => {
  const mock = await createMockHost({
    items: [sessionItem({ id: 's1', cwd: '/work/a' })],
    workspaces: [
      { workspaceId: 'ws-a', path: '/work/a', title: 'A', sessionIds: ['s1'], defaultEnvironmentId: 'env-a' },
    ],
    environments: [
      {
        environmentId: 'env-a',
        resources: [{ kind: 'dir', path: '/work/a' }, { kind: 'dir', path: '/work/a/docs' }],
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  })
  t.after(() => mock.close())
  const result = await probeHost(mock.host(), { timeoutMs: 3000 })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(result.registry.environments, [
    {
      environmentId: 'env-a',
      resources: [{ kind: 'dir', path: '/work/a' }, { kind: 'dir', path: '/work/a/docs' }],
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
  ])
  const [group] = groupSessions('h_1', result.items, result.registry)
  assert.equal(group.environment.environmentId, 'env-a')
  assert.equal(remoteSessionId('multihost:h_1:sess:s1'), 's1')
})
