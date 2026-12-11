import assert from 'node:assert/strict'
import test from 'node:test'

import { CATALOG_ENDPOINT, LEGACY_CATALOG_ENDPOINT, createCatalogReader } from '../lib/catalog.js'
import { CODE } from '../lib/codes.js'

const host = { id: 'h1', origin: 'http://127.0.0.1:1' }

function fakeCall(results) {
  const calls = []
  const call = async (...args) => {
    calls.push(args)
    const next = results.shift()
    assert.ok(next, `多余的调用：${args[1]}`)
    return next
  }
  return { calls, call }
}

test('优先 models/catalog，成功后按 Host 缓存不再探测旧名', async () => {
  const remote = fakeCall([{ ok: true, value: { models: [] } }, { ok: true, value: { models: [] } }])
  const reader = createCatalogReader({ call: remote.call })
  const first = await reader.read(host, { timeoutMs: 123 })
  assert.equal(first.ok, true)
  assert.equal(remote.calls[0][1], CATALOG_ENDPOINT)
  assert.deepEqual(remote.calls[0][2], {})
  assert.deepEqual(remote.calls[0][3], { timeoutMs: 123 })
  await reader.read(host)
  assert.equal(remote.calls[1][1], CATALOG_ENDPOINT)
})

test('端点缺失（not-dsh）时回退旧名并记住命中的端点', async () => {
  const remote = fakeCall([
    { ok: false, code: CODE.NOT_DSH },
    { ok: true, value: { models: [] } },
    { ok: true, value: { models: [] } },
  ])
  const reader = createCatalogReader({ call: remote.call })
  const result = await reader.read(host)
  assert.equal(result.ok, true)
  assert.deepEqual(remote.calls.map((call) => call[1]), [CATALOG_ENDPOINT, LEGACY_CATALOG_ENDPOINT])
  await reader.read(host)
  assert.equal(remote.calls[2][1], LEGACY_CATALOG_ENDPOINT, '命中的端点应被缓存')
})

test('网关 unknown-method 也算端点缺失，值得回退', async () => {
  const remote = fakeCall([
    { ok: false, code: CODE.INCOMPATIBLE, remoteCode: 'gateway/unknown-method' },
    { ok: true, value: { models: [] } },
  ])
  const reader = createCatalogReader({ call: remote.call })
  const result = await reader.read(host)
  assert.equal(result.ok, true)
  assert.equal(remote.calls.length, 2)
})

test('普通错误不换端点重试', async () => {
  const remote = fakeCall([{ ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' }])
  const reader = createCatalogReader({ call: remote.call })
  const result = await reader.read(host)
  assert.equal(result.ok, false)
  assert.equal(remote.calls.length, 1)
})

test('forget 后重新从 models/catalog 探测', async () => {
  const remote = fakeCall([
    { ok: false, code: CODE.NOT_DSH },
    { ok: true, value: {} },
    { ok: true, value: {} },
  ])
  const reader = createCatalogReader({ call: remote.call })
  await reader.read(host)
  reader.forget(host.id)
  await reader.read(host)
  assert.deepEqual(remote.calls.map((call) => call[1]), [
    CATALOG_ENDPOINT,
    LEGACY_CATALOG_ENDPOINT,
    CATALOG_ENDPOINT,
  ])
})
