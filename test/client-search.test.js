/**
 * 跨主机会话搜索：来源合并、失败语义、每来源超时与取消，以及 seen 的
 * 升级后补发协议。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.listeners = new Map()
    this.sent = []
    this.closed = false
  }

  addEventListener(type, listener, options) {
    const list = this.listeners.get(type) ?? []
    if (options?.once) {
      const wrapped = (...args) => {
        this.removeEventListener(type, wrapped)
        listener(...args)
      }
      list.push(wrapped)
    } else {
      list.push(listener)
    }
    this.listeners.set(type, list)
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type)
    if (!list) return
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
  }

  emit(type, event) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  send(text) {
    this.sent.push(text)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.emit('close', {})
  }

  message(value) {
    this.emit('message', { data: JSON.stringify(value) })
  }
}

function createFixture({ localSearch, hosts = [], onRemote, searchSourceTimeoutMs }) {
  const sockets = new Map()
  const localCalls = []
  const disposers = []
  const sandbox = {
    URLSearchParams,
    AbortController,
    AbortSignal,
    atob,
    btoa,
    setTimeout,
    clearTimeout,
    console: { info() {}, warn() {}, error() {} },
  }
  let chunk
  let coreDef = null
  sandbox.window = {
    __ModuleLoader__: {
      load(def) {
        if (def.chunk === 'client.core.js') coreDef = def
        else chunk = def
      },
    },
  }
  for (const name of ['core', 'compat']) {
    runInNewContext(readFileSync(new URL(`../lib/client.${name}.js`, import.meta.url), 'utf8'), sandbox)
  }
  const coreExports = coreDef.factory()
  const compat = chunk.factory(() => coreExports)
  const core = coreExports.createCore({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  })
  const sessions = {
    searchStream(request, signal) {
      localCalls.push({ request, signal })
      return localSearch(request, signal)
    },
  }
  const services = {
    sessions,
    connection: {
      openWebSocket(path) {
        const url = new URL(path, 'http://localhost')
        const hostId = url.searchParams.get('hostId')
        const socket = new FakeSocket(url)
        sockets.set(hostId, socket)
        if (onRemote) {
          setTimeout(() => {
            if (!socket.closed) onRemote(hostId, socket, url)
          }, 0)
        }
        return socket
      },
    },
  }
  const federation = {
    stateFeed: {
      value: {
        hosts: hosts.map((hostId, index) => ({
          hostId,
          status: 'online',
          enabled: true,
          order: index,
        })),
      },
    },
    federated: { workspaces: [], sessions: new Map() },
  }
  compat.createCompat({
    core,
    ctx: { get: (name) => services[name] ?? null },
    serviceOf: (name) => services[name] ?? null,
    federation,
    timers: new Set(),
    onDispose: (fn) => disposers.push(fn),
    pollUntil(install) {
      try {
        return install()
      } catch {
        return false
      }
    },
    ...(searchSourceTimeoutMs ? { searchSourceTimeoutMs } : {}),
  })()
  return {
    sessions,
    sockets,
    localCalls,
    dispose() {
      for (const fn of disposers.splice(0).reverse()) {
        try {
          fn()
        } catch {
          /* 忽略 */
        }
      }
    },
  }
}

async function collect(iterable) {
  const frames = []
  for await (const frame of iterable) frames.push(frame)
  return frames
}

test('搜索合并且单源失败：保留结果，complete=false，seen 走升级后消息', async () => {
  const fixture = createFixture({
    hosts: ['h_1', 'h_2'],
    localSearch: async function* () {
      yield { type: 'matches', items: [{ sessionId: 'local-1', field: 'title', snippet: 'l' }] }
      yield { type: 'done', available: true, complete: true, hasMore: false }
    },
    onRemote(hostId, socket) {
      if (hostId === 'h_1') {
        socket.message({
          type: 'item',
          value: { type: 'matches', items: [{ sessionId: 'r1', field: 'content', snippet: 'r' }] },
        })
        socket.message({ type: 'item', value: { type: 'done', available: true, complete: true, hasMore: false } })
        socket.message({ type: 'end' })
      } else {
        socket.message({ type: 'error', error: { code: 'gateway/internal', message: 'boom' } })
      }
    },
  })
  try {
    const frames = await collect(fixture.sessions.searchStream({
      query: 'hello',
      seen: [
        'multihost:h_1:sess:r1',
        'multihost:h_2:sess:r2',
        'local-1',
      ],
    }, new AbortController().signal))
    const matches = frames.filter((frame) => frame.type === 'matches').flatMap((frame) => frame.items)
    assert.deepEqual(
      matches.map((item) => item.sessionId).sort(),
      ['local-1', 'multihost:h_1:sess:r1'],
    )
    const done = frames.find((frame) => frame.type === 'done')
    assert.deepEqual(JSON.parse(JSON.stringify(done)), {
      type: 'done',
      hasMore: false,
      available: true,
      complete: false,
      progress: { state: 'failed' },
    })
    // 本机来源只收到本机会话的 seen；远端裸 id 不混进本机。
    assert.deepEqual(fixture.localCalls[0].request.seen, ['local-1'])
    const h1 = fixture.sockets.get('h_1')
    const h2 = fixture.sockets.get('h_2')
    assert.equal(h1.url.searchParams.get('seen'), 'deferred')
    assert.equal(h2.url.searchParams.get('seen'), 'deferred')
    assert.deepEqual(JSON.parse(h1.sent[0]), { type: 'seen', seen: ['r1'] })
    assert.deepEqual(JSON.parse(h2.sent[0]), { type: 'seen', seen: ['r2'] })
  } finally {
    fixture.dispose()
  }
})

test('搜索本地失败且远端无可用索引时抛错，不伪装成「索引不可用」', async () => {
  const localError = new Error('local search broke')
  const fixture = createFixture({
    hosts: ['h_1'],
    localSearch: async function* () {
      throw localError
    },
    onRemote(hostId, socket) {
      socket.message({ type: 'item', value: { type: 'done', available: false, complete: true, hasMore: false } })
      socket.message({ type: 'end' })
    },
  })
  try {
    await assert.rejects(
      () => collect(fixture.sessions.searchStream({ query: 'hello' }, new AbortController().signal)),
      /local search broke/,
    )
  } finally {
    fixture.dispose()
  }
})

test('搜索来源超时记为不完整并关闭远端流，不无限挂起', async () => {
  const fixture = createFixture({
    hosts: ['h_1'],
    searchSourceTimeoutMs: 50,
    localSearch: async function* () {
      yield { type: 'done', available: true, complete: true, hasMore: false }
    },
    // 远端不回任何帧，模拟半开连接。
    onRemote() {},
  })
  try {
    const frames = await collect(fixture.sessions.searchStream({ query: 'hello' }, new AbortController().signal))
    assert.deepEqual(JSON.parse(JSON.stringify(frames.find((frame) => frame.type === 'done'))), {
      type: 'done',
      hasMore: false,
      available: true,
      complete: false,
      progress: { state: 'failed' },
    })
    assert.equal(fixture.sockets.get('h_1').closed, true)
  } finally {
    fixture.dispose()
  }
})

test('调用方 abort 会关闭所有搜索流并结束迭代', async () => {
  const controller = new AbortController()
  const fixture = createFixture({
    hosts: ['h_1'],
    localSearch: async function* (_request, signal) {
      yield { type: 'matches', items: [{ sessionId: 'local-1', field: 'title', snippet: 'l' }] }
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    },
    onRemote() {},
  })
  try {
    const iterator = fixture.sessions.searchStream({ query: 'hello' }, controller.signal)[Symbol.asyncIterator]()
    const first = await iterator.next()
    assert.equal(first.done, false)
    controller.abort()
    const rest = await iterator.next()
    assert.equal(rest.done, true)
    assert.equal(fixture.sockets.get('h_1').closed, true)
  } finally {
    fixture.dispose()
  }
})
