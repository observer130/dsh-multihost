import assert from 'node:assert/strict'
import test from 'node:test'

import { sendAsset } from '../lib/index.js'

function fakeRes() {
  const state = { status: 0, headers: {}, body: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers
    },
    end(body) {
      state.body = body === undefined ? '' : String(body)
    },
  }
}

test('远端 text/html 不透传：按纯文本回，且不转发远端其他响应头', () => {
  const res = fakeRes()
  sendAsset(res, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'a=b' },
    body: '<script>alert(1)</script>',
  })
  assert.equal(res.state.status, 200)
  assert.equal(res.state.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(res.state.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.state.headers['x-multihost-upstream'], '200')
  assert.equal(res.state.headers['set-cookie'], undefined)
  assert.equal(res.state.body, '<script>alert(1)</script>')
})

test('远端 JSON 保留 JSON 类型并统一 charset', () => {
  const res = fakeRes()
  sendAsset(res, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=iso-8859-1' },
    body: '{"ok":true}',
  })
  assert.equal(res.state.headers['content-type'], 'application/json; charset=utf-8')
})

test('远端缺少 content-type 时按纯文本回', () => {
  const res = fakeRes()
  sendAsset(res, { status: 404, headers: {}, body: 'not found' })
  assert.equal(res.state.status, 404)
  assert.equal(res.state.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(res.state.headers['x-multihost-upstream'], '404')
  assert.equal(res.state.body, 'not found')
})

test('changes.open 的 204 不回正文也不带 content-length', () => {
  const res = fakeRes()
  sendAsset(res, { status: 204, headers: { 'content-type': 'text/plain' }, body: '' })
  assert.equal(res.state.status, 204)
  assert.equal(res.state.headers['content-length'], undefined)
  assert.equal(res.state.headers['x-multihost-upstream'], '204')
  assert.equal(res.state.body, '')
})
