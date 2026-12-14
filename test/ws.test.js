import assert from 'node:assert/strict'
import test from 'node:test'

import { checkWebSocketUpgrade, writeHttpError } from '../lib/ws.js'

const KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

function request(overrides = {}) {
  return {
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-version': '13',
      'sec-websocket-key': KEY,
      ...overrides,
    },
  }
}

test('合法握手按 RFC 6455 计算 accept', () => {
  const ws = checkWebSocketUpgrade(request())
  assert.deepEqual(ws, { ok: true, key: KEY, accept: 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=' })
})

test('upgrade / connection 按逗号分隔 token 解析且大小写不敏感', () => {
  const ws = checkWebSocketUpgrade(request({ upgrade: 'WebSocket', connection: 'keep-alive, Upgrade' }))
  assert.equal(ws.ok, true)
})

test('缺少或错误的 upgrade 头返回 400', () => {
  assert.deepEqual(checkWebSocketUpgrade(request({ upgrade: 'h2c' })), {
    ok: false,
    status: 400,
    reason: 'bad-upgrade',
    headers: {},
  })
  assert.equal(checkWebSocketUpgrade(request({ upgrade: undefined })).reason, 'bad-upgrade')
})

test('connection 头不含 Upgrade 返回 400', () => {
  assert.deepEqual(checkWebSocketUpgrade(request({ connection: 'keep-alive' })), {
    ok: false,
    status: 400,
    reason: 'bad-connection',
    headers: {},
  })
})

test('版本缺失或不是 13 返回 426 并告知支持 13', () => {
  for (const version of ['8', undefined, '13, 8']) {
    assert.deepEqual(checkWebSocketUpgrade(request({ 'sec-websocket-version': version })), {
      ok: false,
      status: 426,
      reason: 'unsupported-websocket-version',
      headers: { 'sec-websocket-version': '13' },
    })
  }
})

test('key 缺失或为空白返回 400', () => {
  for (const key of [undefined, '', '   ']) {
    assert.deepEqual(checkWebSocketUpgrade(request({ 'sec-websocket-key': key })), {
      ok: false,
      status: 400,
      reason: 'bad-websocket-key',
      headers: {},
    })
  }
})

test('writeHttpError 写出状态行、额外头与正文并销毁 socket', () => {
  const state = { writes: [], destroyed: false }
  const socket = {
    write(chunk) {
      state.writes.push(String(chunk))
    },
    destroy() {
      state.destroyed = true
    },
  }
  writeHttpError(socket, 426, 'unsupported-websocket-version', { 'sec-websocket-version': '13' })
  const raw = state.writes.join('')
  assert.equal(raw.startsWith('HTTP/1.1 426 unsupported-websocket-version\r\n'), true)
  assert.match(raw, /^content-type: text\/plain; charset=utf-8\r$/m)
  assert.match(raw, /^sec-websocket-version: 13\r$/m)
  assert.equal(raw.endsWith('\r\n\r\nunsupported-websocket-version\n'), true)
  assert.equal(state.destroyed, true)
})
