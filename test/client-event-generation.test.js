/**
 * 远端 `$events` 交互的生命周期（`startControlBridge` 的 `openEvents`）。
 *
 * 0.3.0-rc.1 的远端网关在新 `$events` 客户端连上时，会把所有 pending 的
 * waterfall 事件重新投递一遍（`openRemoteEvents` → `deliverRemoteEvent`）。
 * 插件原先的事件桥有两个问题：
 *   1. 连接断开时没有中止本代际里仍在等待的 `dispatchWaterfall`（官方
 *      `ClientRemoteEvents.pumpEvents` 会 abort 全部 active 控制器）；
 *   2. 同一条事件重复到达时直接再派发一次。
 * 结果是每次重连都会为同一个提问多建一张匿名 `PendingQuestion` 卡片：用户
 * 提交的是最新那张，而旧卡的 `answerQuestion` 永远悬着，`PendingInteractionDomain`
 * 于是回退显示旧卡——表现就是「提交后对话框不消失」。
 *
 * 这里用假的 WebSocket / `/state` / `connection` 验证：
 *  - ready 之前不派发（没有 clientId 结果送不回远端）；
 *  - 同一代际里重复的 waterfall 只派发一次；
 *  - 事件流断开时中止本代际的等待，且不误伤已结束的请求；
 *  - 重连后远端重投的事件重新派发，并用新的 clientId 回结果；
 *  - `cancel` 中止对应等待。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientModule } from './support/client-module.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return
    await sleep(2)
  }
  throw new Error(`等待超时：${label}`)
}

function fakeEventTarget() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
  }
}

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.listeners = new Map()
    this.sent = []
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
    if (type === 'close' && this.readyState === 3) fn({})
  }

  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }

  emitItem(value) {
    this.emit('message', { data: JSON.stringify({ type: 'item', value }) })
  }

  open() {
    this.readyState = 1
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close', {})
  }
}

test('远端事件流重连不产生重复提问等待，断开时中止旧代际', async (t) => {
  const { startControlBridge, startStateFeed } = await loadClientModule()

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    consoleWarn: console.warn,
  }
  const fakeWindow = fakeEventTarget()
  const fakeDocument = { visibilityState: 'visible', ...fakeEventTarget() }
  globalThis.window = fakeWindow
  globalThis.document = fakeDocument
  console.warn = () => {}

  let hosts = [{ hostId: 'h1', status: 'online' }]
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/state') ? { ok: true, hosts } : { ok: true }
    return { ok: true, status: 200, async json() { return body } }
  }

  const sockets = []
  const connection = {
    openWebSocket(url) {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      socket.open()
      return socket
    },
  }
  const eventSockets = () => sockets.filter((socket) => socket.url.includes('/events?'))
  const dispatchCalls = []
  const remote = {
    events: {
      dispatchWaterfall(target, frame, signal) {
        const call = { target, frame, signal }
        call.promise = new Promise((resolve, reject) => {
          call.resolve = resolve
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
        })
        dispatchCalls.push(call)
        return call.promise
      },
    },
  }
  const ctx = {
    extend(options) {
      return { name: options.name }
    },
    get(name) {
      if (name === 'connection') return connection
      if (name === 'remote') return remote
      return undefined
    },
  }

  let stopBridge = null
  let stopState = null
  t.after(() => {
    stopBridge?.()
    stopState?.()
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    console.warn = previous.consoleWarn
  })

  stopBridge = startControlBridge(ctx)
  stopState = startStateFeed()
  await until(() => eventSockets().length === 1, '首次建立事件流')
  const first = eventSockets()[0]

  const question = {
    event: 'user-questions/request',
    eventId: 'ev-1',
    agentId: 'session-1',
    request: { timeout: 120_000, questions: [{ id: 'deploy', question: '部署范围' }] },
  }

  // ready 之前送达的 waterfall 不建卡、不派发（没有 clientId 送不回结果）。
  first.emitItem({ type: 'waterfall', ...question })
  await sleep(15)
  assert.equal(dispatchCalls.length, 0)

  first.emitItem({ type: 'ready', clientId: 'c1' })
  first.emitItem({ type: 'waterfall', ...question })
  await until(() => dispatchCalls.length === 1, '第一次派发 waterfall')
  assert.equal(dispatchCalls[0].target.name, 'multihost:remote-agent:multihost:h1:sess:session-1')
  assert.equal(dispatchCalls[0].frame.type, 'request')
  assert.equal(dispatchCalls[0].frame.eventId, 'ev-1')
  assert.equal(dispatchCalls[0].frame.request.questions[0].id, 'deploy')

  // 同一代际里同一条事件重投只应派发一次。
  first.emitItem({ type: 'waterfall', ...question })
  await sleep(15)
  assert.equal(dispatchCalls.length, 1)

  // 另一条事件正常派发、回结果时带 clientId + eventId。
  first.emitItem({ type: 'waterfall', ...question, eventId: 'ev-2' })
  await until(() => dispatchCalls.length === 2, '第二条 waterfall')
  dispatchCalls[1].resolve({ kind: 'result', value: { answers: [{ id: 'deploy', selected: ['b'] }] } })
  await until(() => first.sent.length === 1, '回传 ev-2 结果')
  assert.deepEqual(first.sent[0], {
    type: 'result',
    value: {
      clientId: 'c1',
      eventId: 'ev-2',
      outcome: { kind: 'result', value: { answers: [{ id: 'deploy', selected: ['b'] }] } },
    },
  })
  await sleep(10)
  assert.equal(dispatchCalls[1].signal.aborted, false)

  // 主机探活失败 → /state 报离线 → sync 关闭事件流 → 未完成的等待被中止。
  hosts = [{ hostId: 'h1', status: 'offline' }]
  fakeWindow.dispatch('multihost:refresh')
  await until(() => first.readyState === 3, '离线关闭事件流')
  await until(() => dispatchCalls[0].signal.aborted, '旧代际等待被中止')
  assert.match(String(dispatchCalls[0].signal.reason?.message), /事件流已断开/)
  assert.equal(dispatchCalls[1].signal.aborted, false)
  await sleep(20)
  assert.equal(dispatchCalls.length, 2)

  // 恢复在线 → 重开事件流；远端重投同一条 pending 事件 → 新代际重新派发一次。
  hosts = [{ hostId: 'h1', status: 'online' }]
  fakeWindow.dispatch('multihost:refresh')
  await until(() => eventSockets().length === 2, '重连后重新建立事件流')
  const second = eventSockets()[1]
  second.emitItem({ type: 'ready', clientId: 'c2' })
  second.emitItem({ type: 'waterfall', ...question })
  await until(() => dispatchCalls.length === 3, '重连后重投事件')
  assert.equal(dispatchCalls[2].frame.eventId, 'ev-1')
  assert.equal(dispatchCalls[2].signal.aborted, false)
  // 新代际内再次重投仍幂等。
  second.emitItem({ type: 'waterfall', ...question })
  await sleep(15)
  assert.equal(dispatchCalls.length, 3)

  dispatchCalls[2].resolve({ kind: 'result', value: { ok: true } })
  await until(() => second.sent.length === 1, '用新 clientId 回传结果')
  assert.deepEqual(second.sent[0], {
    type: 'result',
    value: { clientId: 'c2', eventId: 'ev-1', outcome: { kind: 'result', value: { ok: true } } },
  })

  // cancel 帧中止对应等待，不回结果。
  second.emitItem({ type: 'waterfall', ...question, eventId: 'ev-3' })
  await until(() => dispatchCalls.length === 4, '第三条 waterfall')
  second.emitItem({ type: 'cancel', eventId: 'ev-3' })
  await until(() => dispatchCalls[3].signal.aborted, 'cancel 中止等待')
  await sleep(15)
  assert.equal(second.sent.length, 1)
})
