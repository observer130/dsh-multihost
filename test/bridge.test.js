import assert from 'node:assert/strict'
import test from 'node:test'

import { createReadonlyStreamUpgrade } from '../lib/bridge.js'

function fakeSocket() {
  const state = { writes: [], destroyed: false }
  return {
    state,
    setNoDelay() {},
    write(chunk) {
      state.writes.push(String(chunk))
    },
    destroy() {
      state.destroyed = true
    },
    on() {},
  }
}

function request(url, {
  key = 'dGhlIHNhbXBsZSBub25jZQ==',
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

test('拒绝非回环请求，不进入流代理', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { remoteAddress: '10.0.0.1' }), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 403'), true)
  assert.equal(socket.state.destroyed, true)
})

test('未知 Host 返回 404', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=nope'), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 404'), true)
})

test('参数解析拒绝时按调用方文案返回 400', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    badRequestReason: 'bad-address',
    resolveRequest: () => null,
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1'), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 400 bad-address'), true)
})

test('resolveRequest 抛错等价于拒绝，不泄露异常', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => {
      throw new Error('secret')
    },
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1'), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 400 bad-request'), true)
  assert.equal(socket.state.writes.join('').includes('secret'), false)
})

test('缺少 WebSocket key 返回 400，不发起远端连接', async () => {
  const upgrade = createReadonlyStreamUpgrade(peers, {}, {
    resolveRequest: () => ({ endpoint: 'session/control' }),
  })
  const socket = fakeSocket()
  await upgrade(request('/x?hostId=h1', { key: null }), socket, null)
  assert.equal(socket.state.writes[0].startsWith('HTTP/1.1 400 bad-websocket-key'), true)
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
