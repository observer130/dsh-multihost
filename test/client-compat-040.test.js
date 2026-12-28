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
            return { addEventListener() {}, close() {} }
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
  return { calls, sockets, eventSources, invoke, services, core }
}

test('0.4 workspaceFiles 按 WorkspaceLocation 转发：list/read/stat/search/readBytes', async () => {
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

test('workspaceFiles/changes 与 session/follow 的查询参数带上 location 与 0.4 选项', () => {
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

test('0.4 工作树/终端/提问流按主机桥接，unary 参数按新协议改写', async () => {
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
          json: async () => ({ ok: true, value: { unavailable: [{ kind: 'dir', path: '/work/missing' }] } }),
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

  const ok = await workspaces.checkResources([{ kind: 'dir', path: '/work/missing' }])
  assert.equal(ok, true)
  assert.equal(calls[1].body.endpoint, 'workspace/checkResources')
  assert.deepEqual(calls[1].body.args, { request: { resources: [{ kind: 'dir', path: '/work/missing' }] } })
  assert.ok(unavailableSource.getSnapshot().has('/work/missing'))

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
