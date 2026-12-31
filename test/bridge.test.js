import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { createReadonlyStreamUpgrade } from '../lib/bridge.js'
import { createControlUpgrade } from '../lib/control.js'
import { CODE } from '../lib/codes.js'
import { createReadonlyStreamUpgradeForOrigin } from '../lib/readonly.js'
import { decodeFrames, encodeFrame } from '../lib/stream.js'
import { createMockHost } from './support/mock-host.js'

// RFC 6455 §1.3 的固定样例：Accept 算错（大小写/拼接顺序）这里直接红。
const RFC_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const RFC_ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
const OPCODE_TEXT = 0x1
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

/** 够 bridge 用的假 socket：只实现 setNoDelay/write/destroy + EventEmitter。 */
function fakeSocket() {
  const state = { writes: [], destroyed: false }
  const socket = new EventEmitter()
  socket.state = state
  socket.setNoDelay = () => {}
  socket.write = (chunk) => {
    state.writes.push(chunk)
    return true
  }
  socket.destroy = () => {
    state.destroyed = true
  }
  return socket
}

function request(url, {
  key = RFC_KEY,
  remoteAddress = '127.0.0.1',
  upgrade = 'websocket',
  connection = 'Upgrade',
  version = '13',
} = {}) {
  return {
    method: 'GET',
    url,
    headers: {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      ...(upgrade === null ? {} : { upgrade }),
      ...(connection === null ? {} : { connection }),
      ...(version === null ? {} : { 'sec-websocket-version': version }),
      ...(key === null ? {} : { 'sec-websocket-key': key }),
    },
    socket: { remoteAddress },
  }
}

const peers = { getHost: (id) => (id === 'h1' ? { id: 'h1', origin: 'http://127.0.0.1:9999' } : null) }

function upgradeOf(options = {}) {
  return createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
    ...options,
  })
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

/** 第 0 条写的是 HTTP 响应；之后才是服务端 WS 帧。 */
function framesOf(socket) {
  const tail = socket.state.writes.slice(1).filter((entry) => Buffer.isBuffer(entry))
  if (tail.length === 0) return []
  return decodeFrames(Buffer.concat(tail)).frames
}

function messagesOf(socket) {
  return framesOf(socket)
    .filter((frame) => frame.opcode === OPCODE_TEXT)
    .map((frame) => JSON.parse(frame.payload.toString('utf8')))
}

/**
 * 起假远端并完成一次真实握手：`/status` 的 upgrade → 换 cookie → mux →
 * 远端 item 帧。返回的 socket 上 `emit('data')` 可模拟浏览器上行帧。
 */
async function openBridge(t, options = {}) {
  const mock = await createMockHost(options)
  // 先断浏览器侧（bridge 会据此关闭远端 mux 连接），mock.close() 才等得到；
  // 反过来 close() 等不到 upgraded socket 会一直挂住，测试报超时。
  t.after(async () => {
    socket.emit('close')
    await mock.close()
  })
  const upgrade = createControlUpgrade(
    { getHost: (id) => (id === 'h1' ? mock.host() : null) },
    { requestTimeoutMs: 3000 },
    { endpoint: 'sessionStatus/follow' },
  )
  const socket = fakeSocket()
  await upgrade(request('/status?hostId=h1'), socket, null)
  const head = String(socket.state.writes[0])
  assert.match(head, /^HTTP\/1\.1 101/)
  assert.ok(head.includes(`Sec-WebSocket-Accept: ${RFC_ACCEPT}`), `握手 Accept 不对：${head}`)
  await waitFor(() => messagesOf(socket).length > 0, '远端 item 帧')
  return { mock, socket }
}

test('远端正常结束：浏览器收到 end 帧而不是 error', async (t) => {
  const { socket } = await openBridge(t, { streamEnd: true })
  await waitFor(() => messagesOf(socket).some((message) => message.type === 'end'), 'end 帧')
  assert.equal(messagesOf(socket).some((message) => message.type === 'error'), false)
})

test('搜索 seen 由升级后的消息补发，不进入查询串', async (t) => {
  const mock = await createMockHost()
  const socket = fakeSocket()
  t.after(async () => {
    socket.emit('close')
    await mock.close()
  })
  const upgrade = createReadonlyStreamUpgradeForOrigin(
    { getHost: (id) => (id === 'h1' ? mock.host() : null) },
    { requestTimeoutMs: 3000 },
  )
  await upgrade(
    request('/stream?hostId=h1&endpoint=session/searchStream&query=hello&seen=deferred'),
    socket,
    null,
  )
  assert.match(String(socket.state.writes[0]), /^HTTP\/1\.1 101/)
  assert.equal(mock.calls.open, undefined, '收到 seen 消息前不应打开远端流')
  socket.emit('data', encodeFrame(OPCODE_TEXT, Buffer.from(JSON.stringify({ type: 'seen', seen: ['s1', 's2'] }))))
  await waitFor(() => mock.calls.open !== undefined, '远端搜索流打开')
  assert.equal(mock.calls.open.endpoint, 'session/searchStream')
  assert.deepEqual(mock.calls.open.payload.args, { request: { query: 'hello', seen: ['s1', 's2'] } })
})

test('拒绝非回环请求，不进入流代理', async () => {
  const upgrade = upgradeOf()
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { remoteAddress: '192.0.2.1' }), socket, null)
  assert.match(String(socket.state.writes[0]), /^HTTP\/1\.1 403/)
  assert.equal(socket.state.destroyed, true)
})

test('未知 Host 返回 404', async () => {
  const upgrade = upgradeOf()
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=nope'), socket, null)
  assert.match(String(socket.state.writes[0]), /^HTTP\/1\.1 404/)
})

test('参数解析拒绝时按调用方文案返回 400', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    badRequestReason: 'bad-address',
    resolveRequest: () => null,
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1'), socket, null)
  assert.match(String(socket.state.writes[0]), /^HTTP\/1\.1 400 bad-address/)
})

test('resolveRequest 抛错等价于拒绝，不泄露异常', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => {
      throw new Error('secret')
    },
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1'), socket, null)
  assert.match(String(socket.state.writes[0]), /^HTTP\/1\.1 400 bad-request/)
  assert.equal(socket.state.writes.join('').includes('secret'), false)
})

test('缺少 WebSocket key 返回 400，不发起远端连接', async () => {
  const upgrade = upgradeOf()
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { key: null }), socket, null)
  assert.match(String(socket.state.writes[0]), /^HTTP\/1\.1 400 bad-websocket-key/)
})

test('握手成功后把远端 item 帧转成浏览器文本帧', async (t) => {
  const { mock, socket } = await openBridge(t)
  assert.equal(messagesOf(socket)[0].type, 'item')
  assert.equal(messagesOf(socket)[0].value.type, 'baseline')
  assert.equal(mock.calls.open.endpoint, 'sessionStatus/follow')
  assert.deepEqual(mock.calls.open.payload.args, {})
})

test('浏览器 PING 回 PONG，且服务端帧不带掩码', async (t) => {
  const { socket } = await openBridge(t)
  socket.emit('data', encodeFrame(OPCODE_PING, Buffer.from('hb')))
  await waitFor(() => framesOf(socket).some((frame) => frame.opcode === OPCODE_PONG), 'PONG 帧')
  const pong = framesOf(socket).find((frame) => frame.opcode === OPCODE_PONG)
  assert.deepEqual(pong.payload, Buffer.from('hb'))
  const raw = socket.state.writes.find((buffer) => buffer.length >= 2 && buffer[0] === 0x8a)
  assert.ok(raw, '没有找到 PONG 原始帧')
  assert.equal(raw[1] & 0x80, 0, '服务端帧不得加掩码')
})

test('浏览器 CLOSE 结束桥接并回 CLOSE 帧', async (t) => {
  const { socket } = await openBridge(t)
  socket.emit('data', encodeFrame(OPCODE_CLOSE, Buffer.alloc(0)))
  await waitFor(() => socket.state.destroyed, 'socket 关闭')
  assert.ok(framesOf(socket).some((frame) => frame.opcode === OPCODE_CLOSE))
})

test('单个上行 chunk 超过 1MB 直接 DENIED', async (t) => {
  const { socket } = await openBridge(t)
  socket.emit('data', Buffer.alloc(1024 * 1024 + 1))
  await waitFor(() => socket.state.destroyed, 'socket 关闭')
  const error = messagesOf(socket).filter((message) => message.type === 'error').at(-1)
  assert.equal(error.error.code, CODE.DENIED)
  assert.match(error.error.message, /帧过大/)
})

test('声明帧长超过 4MB 判不兼容（不按声明长度分配内存）', async (t) => {
  const { socket } = await openBridge(t)
  const header = Buffer.alloc(10)
  header[0] = 0x81
  header[1] = 0x80 | 127 // 带掩码 + 64 位长度
  header.writeBigUInt64BE(BigInt(5 * 1024 * 1024), 2)
  socket.emit('data', header)
  await waitFor(() => socket.state.destroyed, 'socket 关闭')
  const error = messagesOf(socket).filter((message) => message.type === 'error').at(-1)
  assert.equal(error.error.code, CODE.INCOMPATIBLE)
  assert.match(error.error.message, /帧过大/)
})

test('upgrade 头不是 websocket 时返回 400', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { upgrade: 'h2c' }), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 400 bad-upgrade'), true)
  assert.equal(socket.state.destroyed, true)
})

test('connection 头不含 Upgrade 时返回 400', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { connection: 'keep-alive' }), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 400 bad-connection'), true)
  assert.equal(socket.state.destroyed, true)
})

test('WebSocket 版本不是 13 时返回 426 并告知支持版本', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { version: '8' }), socket, null)
  const raw = socket.state.writes[0]
  assert.equal(raw.startsWith('HTTP/1.1 426 unsupported-websocket-version'), true)
  assert.match(raw, /^sec-websocket-version: 13\r$/m)
  assert.equal(socket.state.destroyed, true)
})
