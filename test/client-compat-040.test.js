import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

function loadChunks(sandbox) {
  const chunks = new Map()
  sandbox.window = { __ModuleLoader__: { load(def) { chunks.set(`./${def.chunk}`, def) } } }
  for (const name of ['core', 'compat']) {
    runInNewContext(readFileSync(new URL(`../lib/client.${name}.js`, import.meta.url), 'utf8'), sandbox)
  }
  const coreExports = chunks.get('./client.core.js').factory()
  return { chunks, coreExports, compat: chunks.get('./client.compat.js').factory(() => coreExports) }
}

function rpcFixture(reply) {
  const calls = []
  const sockets = []
  const socketObjects = []
  const socketCloses = []
  const eventSources = []
  const sandbox = {
    URLSearchParams,
    atob,
    btoa,
    setTimeout: () => 1,
    clearTimeout() {},
    console: { info() {}, warn() {}, error() {} },
    EventSource: class {
      constructor(url) {
        this.url = url
        this.listeners = new Map()
        eventSources.push(this)
      }
      addEventListener(type, fn) {
        this.listeners.set(type, fn)
      }
      close() {}
    },
  }
  const { coreExports, compat } = loadChunks(sandbox)
  const core = coreExports.createCore({
    fetchImpl: async (path, options) => {
      const body = options?.body ? JSON.parse(options.body) : null
      calls.push({ path, body })
      const result = typeof reply === 'function' ? reply(body, calls.length) : reply
      return { ok: result.ok !== false, json: async () => result }
    },
  })
  const services = new Map()
  for (const name of [
    'commands', 'workspaceFiles', 'session', 'fileReferences', 'skills', 'sessionReferenceResolver',
    'agentTeams', 'terminal', 'userQuestions', 'messageFeedback', 'job', 'models', 'worktreeUi',
    'subagents', 'agentPresets',
  ]) {
    const service = {
      invokeRemote(direct, scoped, callerCtx, args) {
        calls.push({ local: direct?.descriptor?.namespace + '/' + direct?.descriptor?.method, args })
        return 'local'
      },
    }
    services.set(name, { service })
  }
  const ctx = {
    remote: { namespaces: services },
    get: (name) => {
      if (name === 'remote') return ctx.remote
      if (name === 'connection') {
        return {
          openWebSocket(path) {
            sockets.push(new URL(path, 'http://localhost'))
            const listeners = new Map()
            const socket = {
              addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, new Set())
                listeners.get(type).add(fn)
              },
              emit(type, event = {}) {
                for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
              },
              close() {
                socketCloses.push(path)
              },
            }
            socketObjects.push(socket)
            return socket
          },
        }
      }
      return null
    },
  }
  const federated = {
    workspaces: [],
    sessions: new Map([['multihost:h_1:sess:raw-1', { __multihostHostId: 'h_1' }]]),
    stateFeed: { value: { hosts: [] } },
  }
  compat.createCompat({
    core,
    ctx,
    federated,
    timers: new Set(),
    onDispose() {},
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
  })()
  const invoke = (namespace, method, mode, ...args) => {
    const service = services.get(namespace).service
    return service.invokeRemote({
      descriptor: { namespace, method, ...(mode ? { mode } : {}) },
    }, null, null, args)
  }
  return { calls, sockets, socketObjects, socketCloses, eventSources, invoke, services, core }
}

test('workspaceFiles 按 WorkspaceLocation 转发：list/read/stat/search/readBytes', async () => {
  const fixture = rpcFixture((body) => {
    if (body.endpoint === 'workspaceFiles/readBytes') {
      return {
        ok: true,
        value: { offset: 0, data: null, eof: true, absolutePath: '/a', version: 'v' },
        attachments: [{ path: ['data'], base64: 'aGk=' }],
      }
    }
    return { ok: true, value: { ok: true } }
  })
  const virtual = 'multihost:h_1:sess:raw-1'
  const location = { path: '/a', hostId: 'exec-1' }
  await fixture.invoke('workspaceFiles', 'read', null, virtual, location, { offset: 2, limit: 9 })
  await fixture.invoke('workspaceFiles', 'list', null, virtual, location)
  await fixture.invoke('workspaceFiles', 'stat', null, virtual, location)
  await fixture.invoke('workspaceFiles', 'search', null, virtual, location, { query: 'x', excludedPaths: [], includeHidden: false, respectGitignore: true })
  const argsOf = (index) => fixture.calls[index - 1].body.args
  assert.deepEqual(argsOf(1), {
    workspaceFileScopeId: 'raw-1',
    location,
    range: { offset: 2, limit: 9 },
  })
  assert.deepEqual(argsOf(2), { workspaceFileScopeId: 'raw-1', location })
  assert.deepEqual(argsOf(3), { workspaceFileScopeId: 'raw-1', location })
  assert.deepEqual(argsOf(4), {
    workspaceFileScopeId: 'raw-1',
    location,
    request: { query: 'x', excludedPaths: [], includeHidden: false, respectGitignore: true },
  })
  const bytes = await fixture.invoke('workspaceFiles', 'readBytes', null, virtual, location, { range: { offset: 0, length: 2 } })
  assert.equal(fixture.calls[4].body.endpoint, 'workspaceFiles/readBytes')
  assert.deepEqual(fixture.calls[4].body.args, {
    workspaceFileScopeId: 'raw-1',
    location,
    options: { range: { offset: 0, length: 2 } },
  })
  assert.equal(Object.prototype.toString.call(bytes.value.data), '[object Uint8Array]', '二进制结果应按附件路径还原成 Uint8Array')
  assert.equal(Buffer.from(bytes.value.data).toString(), 'hi')
})

test('workspaceFiles/changes 与 session/follow 的查询参数带上 location 与流选项', () => {
  const fixture = rpcFixture({ ok: true, value: {} })
  const virtual = 'multihost:h_1:sess:raw-1'
  const changes = fixture.invoke(
    'workspaceFiles',
    'changes',
    'stream',
    virtual,
    { path: '/work/a', hostId: 'exec-1' },
  )
  const changesIterator = changes[Symbol.asyncIterator]()
  void changesIterator.next()
  const changesUrl = new URL(fixture.eventSources.at(-1).url, 'http://localhost')
  assert.equal(changesUrl.pathname, '/dsh-multihost/api/watch')
  assert.deepEqual(Object.fromEntries(changesUrl.searchParams), {
    hostId: 'h_1',
    sessionId: 'raw-1',
    path: '/work/a',
    locationHostId: 'exec-1',
  })
  changes.dispose()

  const follow = fixture.invoke('session', 'follow', 'stream', {
    address: { kind: 'session', sessionId: virtual },
    activate: true,
    assistantStream: true,
    maxMessages: 20,
    turnWindow: { minMessages: 5, minTurns: 2 },
  })
  const followIterator = follow[Symbol.asyncIterator]()
  void followIterator.next()
  const followUrl = fixture.sockets.at(-1)
  assert.equal(followUrl.pathname, '/dsh-multihost/api/follow')
  assert.deepEqual(Object.fromEntries(followUrl.searchParams), {
    hostId: 'h_1',
    sessionId: 'raw-1',
    activate: '1',
    assistantStream: '1',
    maxMessages: '20',
    turnWindow: '{"minMessages":5,"minTurns":2}',
  })
  follow.dispose()
})

test('工作树/终端/提问流按主机桥接，unary 参数按新协议改写', async () => {
  const fixture = rpcFixture({ ok: true, value: { accepted: true } })
  const virtual = 'multihost:h_1:sess:raw-1'
  await fixture.invoke('worktreeUi', 'requestWorktree', null, virtual, 'main', 'feat/x')
  await fixture.invoke('worktreeUi', 'retryWorktree', null, virtual, false)
  await fixture.invoke('worktreeUi', 'worktreeBases', null, virtual, 'fe')
  await fixture.invoke('worktreeUi', 'worktreeCleanup', null, virtual, null)
  await fixture.invoke('userQuestions', 'holdTimeout', null, virtual, 'timeout-1')
  await fixture.invoke('session', 'resumeQueue', null, { sessionId: virtual })
  await fixture.invoke('session', 'events', null, { address: { kind: 'session', sessionId: virtual }, maxMessages: 20 })
  const args = fixture.calls.map((call) => call.body?.args ?? call)
  assert.deepEqual(args[0], { sessionId: 'raw-1', from: 'main', name: 'feat/x' })
  assert.deepEqual(args[1], { sessionId: 'raw-1', fetch: false })
  assert.deepEqual(args[2], { sessionId: 'raw-1', query: 'fe' })
  assert.deepEqual(args[3], { sessionId: 'raw-1', revision: null })
  assert.deepEqual(args[4], { agentId: 'raw-1', id: 'timeout-1' })
  assert.deepEqual(args[5], { request: { sessionId: 'raw-1' } })
  assert.deepEqual(args[6], {
    request: { address: { kind: 'session', sessionId: 'raw-1' }, maxMessages: 20 },
  })

  for (const [namespace, method, args, expected] of [
    ['worktreeUi', 'follow', [virtual], { endpoint: 'worktreeUi/follow', sessionId: 'raw-1' }],
    ['terminal', 'watch', [virtual], { endpoint: 'terminal/watch', sessionId: 'raw-1' }],
    ['userQuestions', 'attachWait', [virtual, 'call-1'], { endpoint: 'userQuestions/attachWait', sessionId: 'raw-1', callId: 'call-1' }],
    ['userQuestions', 'watchTimeout', [virtual, 'timeout-1'], { endpoint: 'userQuestions/watchTimeout', sessionId: 'raw-1', id: 'timeout-1' }],
  ]) {
    const handle = fixture.invoke(namespace, method, 'stream', ...args)
    const iterator = handle[Symbol.asyncIterator]()
    void iterator.next()
    const socket = fixture.sockets.at(-1)
    assert.equal(socket.pathname, '/dsh-multihost/api/stream')
    const params = Object.fromEntries(socket.searchParams)
    assert.equal(params.hostId, 'h_1')
    for (const [key, value] of Object.entries(expected)) assert.equal(params[key], value)
    handle.dispose()
  }
})

test('session/projections 返回值虚拟化目录与跨会话引用', async () => {
  const fixture = rpcFixture((body) => {
    if (body.endpoint === 'session/projections') {
      return {
        ok: true,
        value: {
          kind: 'sequenced',
          asOfSeq: 7,
          values: {
            subagentCatalog: [
              { id: 'child', mode: 'continuable', label: '子任务', createdAt: 1 },
              { id: 'external-1', mode: 'external', label: '外部任务', createdAt: 2 },
            ],
            sideConversations: ['side-1'],
            forkLineage: { origin: 'fork', sourceSessionId: 'origin', authoredByViewer: true, workspaceReadOnly: true },
          },
        },
      }
    }
    return { ok: true, value: {} }
  })
  const result = await fixture.invoke('session', 'projections', null, { sessionId: 'multihost:h_1:sess:raw-1' })
  assert.equal(result.ok, true)
  assert.equal(result.value.kind, 'sequenced')
  assert.equal(result.value.asOfSeq, 7)
  assert.equal(result.value.values.subagentCatalog[0].id, 'multihost:h_1:sess:child')
  assert.equal(result.value.values.subagentCatalog[1].id, 'external-1')
  assert.deepEqual(result.value.values.sideConversations, ['multihost:h_1:sess:side-1'])
  assert.equal(result.value.values.forkLineage.sourceSessionId, 'multihost:h_1:sess:origin')
  assert.deepEqual(fixture.calls[0].body.args, { request: { sessionId: 'raw-1' } })
})

test('session/follow opening snapshot 的投影值虚拟化会话引用', async () => {
  const fixture = rpcFixture({ ok: true, value: {} })
  const stream = fixture.invoke('session', 'follow', 'stream', {
    address: { kind: 'session', sessionId: 'multihost:h_1:sess:raw-1' },
  })
  const iterator = stream[Symbol.asyncIterator]()
  const first = iterator.next()
  const socket = fixture.socketObjects.at(-1)
  socket.emit('message', {
    data: JSON.stringify({
      type: 'item',
      value: {
        type: 'snapshot',
        header: { sessionId: 'raw-1' },
        cursor: 3,
        records: [],
        hasMore: false,
        projections: {
          asOfSeq: 3,
          values: {
            subagentCatalog: [{ id: 'child', mode: 'continuable', label: '子任务', createdAt: 1 }],
            sideConversations: ['side-1'],
          },
        },
      },
    }),
  })
  const { done, value } = await first
  assert.equal(done, false)
  assert.equal(value.type, 'snapshot')
  assert.equal(value.cursor, 3)
  assert.equal(value.projections.asOfSeq, 3)
  assert.equal(value.projections.values.subagentCatalog[0].id, 'multihost:h_1:sess:child')
  assert.deepEqual([...value.projections.values.sideConversations], ['multihost:h_1:sess:side-1'])
  stream.dispose()
})

test('转发失败保留远端的业务错误码与 details', async () => {
  const fixture = rpcFixture({
    ok: false,
    code: 'remote-error',
    remoteCode: 'workspace-file/not-found',
    message: 'no such file',
    details: { path: '/a' },
  })
  const result = await fixture.invoke(
    'workspaceFiles',
    'stat',
    null,
    'multihost:h_1:sess:raw-1',
    { path: '/a' },
  )
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    ok: false,
    error: { code: 'workspace-file/not-found', message: 'no such file', details: { path: '/a' } },
  })
})

test('工作区环境：远端环境并入可观察源，updateEnvironment/checkResources 按归属改投', async () => {
  const calls = []
  const sandbox = {
    URLSearchParams,
    atob,
    btoa,
    setTimeout: () => 1,
    clearTimeout() {},
    console: { info() {}, warn() {}, error() {} },
  }
  const { coreExports, compat } = loadChunks(sandbox)
  const core = coreExports.createCore({
    fetchImpl: async (path, options) => {
      const body = JSON.parse(options.body)
      calls.push({ path, body })
      if (body.endpoint === 'workspace/updateEnvironment') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            value: {
              environment: {
                environmentId: 'env-1',
                resources: [{ kind: 'dir', path: '/work/b' }, { kind: 'dir', path: '/work/c' }],
                updatedAt: '2026-01-03T00:00:00.000Z',
              },
            },
          }),
        }
      }
      if (body.endpoint === 'workspace/checkResources') {
        return {
          ok: true,
          json: async () => ({ ok: true, value: { unavailable: [{ kind: 'dir', path: '/work/a' }] } }),
        }
      }
      return { ok: true, json: async () => ({ ok: true, value: {} }) }
    },
  })
  const localEnv = { environmentId: 'local-env', resources: [{ kind: 'dir', path: '/local' }] }
  const localEnvSnapshot = [localEnv]
  const localUnavailableSnapshot = new Set()
  let invalidated = 0
  let localChecks = 0
  const envSource = { getSnapshot: () => localEnvSnapshot, subscribe: () => () => {} }
  const unavailableSource = { getSnapshot: () => localUnavailableSnapshot, subscribe: () => () => {} }
  const workspaces = {
    list: { getSnapshot: () => ({ items: [{ workspaceId: 'local-ws', path: '/local' }] }) },
    environments: envSource,
    unavailableDirectories: unavailableSource,
    updateEnvironment: async () => { throw new Error('local update not expected') },
    checkResources: async () => { localChecks += 1; return true },
    model: { invalidate() { invalidated += 1 } },
  }
  const federated = {
    workspaces: [
      {
        workspaceId: 'multihost:h_1:ws:ws-1',
        path: 'host:/work/a',
        __multihostHostId: 'h_1',
        __multihostRawWorkspaceId: 'ws-1',
        __multihostEnvironment: {
          environmentId: 'multihost:h_1:env:env-1',
          resources: [{ kind: 'dir', path: '/work/a' }],
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      },
    ],
    sessions: new Map(),
    stateFeed: { value: { hosts: [{ hostId: 'h_1', status: 'online', enabled: true }] } },
  }
  const stateFeed = federated.stateFeed
  const services = { workspaces, federation: { federated, stateFeed } }
  const ctx = {
    get: (name) => services[name] ?? null,
  }
  compat.createCompat({
    core,
    ctx,
    federation: { federated, stateFeed },
    workspaceFlowContext: { editHost: 'h_1', editWorkspaceId: 'multihost:h_1:ws:ws-1' },
    timers: new Set(),
    onDispose() {},
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
  })()

  const environments = envSource.getSnapshot()
  assert.deepEqual(Array.from(environments, (env) => env.environmentId), ['local-env', 'multihost:h_1:env:env-1'])

  const updated = await workspaces.updateEnvironment('multihost:h_1:env:env-1', [
    { kind: 'dir', path: '/work/b' },
    { kind: 'dir', path: '/work/c' },
  ])
  assert.equal(calls[0].body.endpoint, 'workspace/updateEnvironment')
  assert.deepEqual(calls[0].body.args, {
    request: { environmentId: 'env-1', resources: [{ kind: 'dir', path: '/work/b' }, { kind: 'dir', path: '/work/c' }] },
  })
  assert.equal(updated.environmentId, 'multihost:h_1:env:env-1')
  assert.ok(invalidated > 0, 'updateEnvironment 后应通知工作区 store')
  assert.deepEqual(
    Array.from(envSource.getSnapshot().find((env) => env.environmentId === 'multihost:h_1:env:env-1').resources, (r) => r.path),
    ['/work/b', '/work/c'],
  )

  const ok = await workspaces.checkResources([{ kind: 'dir', path: '/work/a' }])
  assert.equal(ok, true)
  assert.equal(calls[1].body.endpoint, 'workspace/checkResources')
  assert.deepEqual(calls[1].body.args, { request: { resources: [{ kind: 'dir', path: '/work/a' }] } })
  assert.ok(unavailableSource.getSnapshot().has('/work/a'))

  const localOk = await workspaces.checkResources([{ kind: 'dir', path: '/local' }])
  assert.equal(localOk, true)
  assert.equal(localChecks, 1, '本地路径仍走官方本机检查')
  assert.equal(calls.length, 2)
  const unavailableGet = unavailableSource.getSnapshot
  assert.equal(unavailableGet(), unavailableGet(), 'unavailableDirectories 快照引用稳定')
  const envGet = envSource.getSnapshot
  assert.equal(envGet(), envGet(), 'environments 快照引用稳定')
})

test('工作区环境更新失败：包装成 WorkspaceCommandError 供编辑对话框分支', async () => {
  const sandbox = { URLSearchParams, setTimeout: () => 1, clearTimeout() {}, console: { info() {}, warn() {}, error() {} } }
  const { coreExports, compat } = loadChunks(sandbox)
  const core = coreExports.createCore({
    fetchImpl: async () => ({
      ok: false,
      json: async () => ({
        ok: false,
        code: 'remote-error',
        remoteCode: 'workspace/environment-resources-invalid',
        message: 'bad resources',
        details: { resources: [] },
      }),
    }),
  })
  const envSource = { getSnapshot: () => [], subscribe: () => () => {} }
  const unavailableSource = { getSnapshot: () => new Set(), subscribe: () => () => {} }
  const workspaces = {
    list: { getSnapshot: () => ({ items: [] }) },
    environments: envSource,
    unavailableDirectories: unavailableSource,
    updateEnvironment: async () => {},
    checkResources: async () => true,
    model: { invalidate() {} },
  }
  const ctx = { get: (name) => (name === 'workspaces' ? workspaces : null) }
  compat.createCompat({
    core,
    ctx,
    federation: { federated: { workspaces: [], sessions: new Map() }, stateFeed: { value: { hosts: [] } } },
    workspaceFlowContext: { editHost: null },
    timers: new Set(),
    onDispose() {},
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
  })()
  await assert.rejects(
    () => workspaces.updateEnvironment('multihost:h_1:env:env-1', [{ kind: 'dir', path: '/x' }]),
    (error) => {
      assert.equal(error.name, 'WorkspaceCommandError')
      assert.equal(error.rpcError.code, 'workspace/environment-resources-invalid')
      assert.deepEqual(error.rpcError.details, { resources: [] })
      return true
    },
  )
})

test('工作区对话框检查文件夹时优先用对话框宿主，不被本地同路径与后台检查劫持', async () => {
  const calls = []
  const sandbox = {
    URLSearchParams,
    atob,
    btoa,
    setTimeout: () => 1,
    clearTimeout() {},
    console: { info() {}, warn() {}, error() {} },
  }
  const { coreExports, compat } = loadChunks(sandbox)
  const core = coreExports.createCore({
    fetchImpl: async (path, options) => {
      const body = JSON.parse(options.body)
      calls.push({ path, body })
      if (body.endpoint === 'workspace/checkResources') {
        return { ok: true, json: async () => ({ ok: true, value: { unavailable: [] } }) }
      }
      return { ok: true, json: async () => ({ ok: true, value: {} }) }
    },
  })
  const localEnv = { environmentId: 'local-env', resources: [{ kind: 'dir', path: '/work/a' }] }
  const envSource = { getSnapshot: () => [localEnv], subscribe: () => () => {} }
  const unavailableSource = { getSnapshot: () => new Set(), subscribe: () => () => {} }
  let localChecks = 0
  const workspaces = {
    list: { getSnapshot: () => ({ items: [{ workspaceId: 'local-ws', path: '/work/a' }] }) },
    environments: envSource,
    unavailableDirectories: unavailableSource,
    updateEnvironment: async () => {},
    checkResources: async () => { localChecks += 1; return true },
    model: { invalidate() {} },
  }
  const federated = {
    workspaces: [
      {
        workspaceId: 'multihost:h_1:ws:ws-1',
        path: 'host:/work/a',
        __multihostHostId: 'h_1',
        __multihostRawWorkspaceId: 'ws-1',
        __multihostEnvironment: {
          environmentId: 'multihost:h_1:env:env-1',
          resources: [{ kind: 'dir', path: '/work/a' }],
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      },
    ],
    sessions: new Map(),
    stateFeed: { value: { hosts: [{ hostId: 'h_1', status: 'online', enabled: true }] } },
  }
  const workspaceFlowContext = {
    editHost: 'h_1',
    editWorkspaceId: 'multihost:h_1:ws:ws-1',
  }
  const ctx = { get: (name) => (name === 'workspaces' ? workspaces : null) }
  compat.createCompat({
    core,
    ctx,
    federation: { federated, stateFeed: federated.stateFeed },
    workspaceFlowContext,
    timers: new Set(),
    onDispose() {},
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
  })()

  // 远端工作区对话框检查远端文件夹：本机恰好有同路径，也不能走本机。
  const ok = await workspaces.checkResources([{ kind: 'dir', path: '/work/a' }])
  assert.equal(ok, true)
  assert.equal(localChecks, 0, '对话框远端路径不能被本机同路径抢走')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.endpoint, 'workspace/checkResources')
  assert.deepEqual(calls[0].body.args, { request: { resources: [{ kind: 'dir', path: '/work/a' }] } })

  // 对话框打开期间，其他会话/本机的后台检查仍按自己的路径走本机，且不覆盖对话框宿主。
  const localOk = await workspaces.checkResources([{ kind: 'dir', path: '/local' }])
  assert.equal(localOk, true)
  assert.equal(localChecks, 1)
  assert.equal(workspaceFlowContext.editHost, 'h_1')
  assert.equal(workspaceFlowContext.editWorkspaceId, 'multihost:h_1:ws:ws-1')

  // 对话框关闭后，同路径检查恢复本地优先。
  workspaceFlowContext.editHost = null
  workspaceFlowContext.editWorkspaceId = null
  await workspaces.checkResources([{ kind: 'dir', path: '/work/a' }])
  assert.equal(localChecks, 2)
  assert.equal(calls.length, 1)
})

test('只读流响应调用方 AbortSignal：取消时关闭远端流，已取消则不发起', async () => {
  const sockets = []
  const sandbox = {
    URLSearchParams,
    atob,
    btoa,
    setTimeout: () => 1,
    clearTimeout() {},
    console: { info() {}, warn() {}, error() {} },
  }
  const { coreExports, compat } = loadChunks(sandbox)
  const core = coreExports.createCore({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) }),
  })
  const service = {
    invokeRemote() {
      return 'local'
    },
  }
  const services = new Map([['userQuestions', { service }]])
  const connection = {
    openWebSocket(path) {
      const socket = {
        path,
        closed: false,
        addEventListener() {},
        close() {
          this.closed = true
        },
      }
      sockets.push(socket)
      return socket
    },
  }
  const ctx = {
    remote: { namespaces: services },
    get(name) {
      if (name === 'remote') return ctx.remote
      if (name === 'connection') return connection
      return null
    },
  }
  const federated = {
    workspaces: [],
    sessions: new Map([['multihost:h_1:sess:raw-1', { __multihostHostId: 'h_1' }]]),
    stateFeed: { value: { hosts: [] } },
  }
  compat.createCompat({
    core,
    ctx,
    federated,
    timers: new Set(),
    onDispose() {},
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
    workspaceFlowContext: { editHost: null, editWorkspaceId: null },
  })()
  const invoke = (namespace, method, ...args) =>
    services.get(namespace).service.invokeRemote(
      { descriptor: { namespace, method, mode: 'stream' } },
      null,
      null,
      args,
    )

  const controller = new AbortController()
  const handle = invoke('userQuestions', 'watchTimeout', 'multihost:h_1:sess:raw-1', 'timeout-1', controller.signal)
  const iterator = handle[Symbol.asyncIterator]()
  const pending = iterator.next()
  assert.equal(sockets.length, 1)
  controller.abort()
  assert.equal((await pending).done, true)
  assert.equal(sockets[0].closed, true)

  const aborted = new AbortController()
  aborted.abort()
  const handle2 = invoke('userQuestions', 'watchTimeout', 'multihost:h_1:sess:raw-1', 'timeout-2', aborted.signal)
  const next = await handle2[Symbol.asyncIterator]().next()
  assert.equal(next.done, true)
  assert.equal(sockets.length, 1, '已取消的 signal 不应发起远端流')
})

test('workspaceFiles/changes 缺 location.path 时首次迭代直接失败，不先发 ready', async () => {
  const fixture = rpcFixture({ ok: true, value: {} })
  const handle = fixture.invoke('workspaceFiles', 'changes', 'stream', 'multihost:h_1:sess:raw-1')
  const iterator = handle[Symbol.asyncIterator]()
  await assert.rejects(
    () => iterator.next(),
    (error) => {
      assert.equal(error.code, 'multihost/bad-stream-request')
      return true
    },
  )
  assert.equal(fixture.eventSources.length, 0)
})

test('终端双工流响应 AbortSignal：已取消不保留连接，运行中取消会关闭连接', () => {
  const fixture = rpcFixture({ ok: true, value: {} })
  const virtual = 'multihost:h_1:sess:raw-1'
  const already = new AbortController()
  already.abort()
  fixture.invoke('terminal', 'attach', 'stream', virtual, 'term-1', already.signal)
  assert.equal(fixture.socketCloses.length, 1, '已取消的 signal 不应保留终端连接')

  const live = new AbortController()
  fixture.invoke('terminal', 'attach', 'stream', virtual, 'term-2', live.signal)
  assert.equal(fixture.socketCloses.length, 1)
  live.abort()
  assert.equal(fixture.socketCloses.length, 2, '运行中取消应关闭终端连接')
})

test('agentPresets 按会话改投远端；list/read 留本机；subagents 续聊与中断走白名单', async () => {
  const fixture = rpcFixture({ ok: true, value: { accepted: true } })
  const virtual = 'multihost:h_1:sess:raw-1'
  await fixture.invoke('agentPresets', 'composed', null, virtual)
  await fixture.invoke('agentPresets', 'label', null, virtual)
  await fixture.invoke('agentPresets', 'select', null, virtual, 'ptc')
  await fixture.invoke('subagents', 'prompt', null, {
    requestId: 'req-1',
    childSessionId: virtual,
    delivery: 'queue',
    content: [{ type: 'text', text: '继续' }],
  })
  await fixture.invoke('subagents', 'interruptByUser', null, virtual)
  const args = fixture.calls.map((call) => call.body?.args ?? call)
  assert.deepEqual(args[0], { agentId: 'raw-1' })
  assert.deepEqual(args[1], { agentId: 'raw-1' })
  assert.deepEqual(args[2], { agentId: 'raw-1', agentPreset: 'ptc' })
  assert.deepEqual(args[3], {
    request: {
      requestId: 'req-1',
      childSessionId: 'raw-1',
      delivery: 'queue',
      content: [{ type: 'text', text: '继续' }],
    },
  })
  assert.deepEqual(args[4], { childSessionId: 'raw-1' })

  // 名册与详情是全局设置/查看，仍由本机服务处理。
  assert.equal(fixture.invoke('agentPresets', 'list', null), 'local')
  assert.equal(fixture.invoke('agentPresets', 'read', null, 'ptc'), 'local')
})

test('晚挂载的可选 namespace 仍会被补装，不落回本机服务', () => {
  const pendingTimers = []
  const sandbox = {
    URLSearchParams,
    atob,
    btoa,
    setTimeout: (fn) => {
      pendingTimers.push(fn)
      return pendingTimers.length
    },
    clearTimeout() {},
    console: { info() {}, warn() {}, error() {} },
  }
  const { coreExports, compat } = loadChunks(sandbox)
  const core = coreExports.createCore({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) }),
  })
  const services = new Map()
  const addService = (name) => {
    const service = { invokeRemote() { return 'local' } }
    services.set(name, { service })
    return service
  }
  addService('session')
  const ctx = {
    remote: { namespaces: services },
    get(name) {
      if (name === 'remote') return ctx.remote
      return null
    },
  }
  const federated = { workspaces: [], sessions: new Map(), stateFeed: { value: { hosts: [] } } }
  compat.createCompat({
    core,
    ctx,
    federation: { federated, stateFeed: federated.stateFeed },
    timers: new Set(),
    onDispose() {},
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
    workspaceFlowContext: { editHost: null, editWorkspaceId: null },
  })()
  assert.ok(pendingTimers.length > 0, '应安排可选 namespace 的补装')
  const late = addService('worktreeUi')
  const original = late.invokeRemote
  for (const fn of pendingTimers.splice(0)) fn()
  assert.notEqual(late.invokeRemote, original)
  assert.equal(late.__multihostInvoker, true)
})
