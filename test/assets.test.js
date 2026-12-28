import test from 'node:test'
import assert from 'node:assert/strict'

import { ASSET_PATHS, assetMethods, readAssetTarget } from '../lib/assets.js'

test('白名单只有交付物卡片与声明文件卡片的四条会话级路由', () => {
  assert.deepEqual([...ASSET_PATHS].sort(), [
    '/api/changes.diff',
    '/api/changes.open',
    '/api/changes.summary',
    '/api/present.open',
  ])
})

test('只有 changes.open 与 present.open 放行 POST，摘要与对比只读', () => {
  assert.deepEqual(assetMethods('/api/changes.summary'), ['GET'])
  assert.deepEqual(assetMethods('/api/changes.diff'), ['GET'])
  assert.deepEqual(assetMethods('/api/changes.open'), ['GET', 'POST'])
  assert.deepEqual(assetMethods('/api/present.open'), ['GET', 'POST'])
})

test('摘要、对比与「打开文件」的 pathname+search 原样放行', () => {
  const summary = readAssetTarget('/api/changes.summary?sessionId=session-abc&seq=12')
  assert.deepEqual(summary, { ok: true, value: '/api/changes.summary?sessionId=session-abc&seq=12' })

  const diff = readAssetTarget('/api/changes.diff?sessionId=session-abc&seq=12&index=0')
  assert.deepEqual(diff, { ok: true, value: '/api/changes.diff?sessionId=session-abc&seq=12&index=0' })

  // 打开动作（POST 由宿主路由层按 method 转发，白名单只校验路径）。
  const open = readAssetTarget('/api/changes.open?sessionId=session-abc&seq=12&index=0')
  assert.deepEqual(open, { ok: true, value: '/api/changes.open?sessionId=session-abc&seq=12&index=0' })
})

test('白名单之外的路径一律拒绝', () => {
  for (const raw of [
    '/api/present.host',
    '/api/session/prompt',
    '/api/changes.summary.evil',
    '/dsh-multihost/api/state',
    '/api/changes.summaryX',
  ]) {
    const result = readAssetTarget(raw)
    assert.equal(result.ok, false, raw)
    assert.equal(result.reason, 'path-not-allowed', raw)
  }
})

test('不是「本站内的 pathname+search」的一律拒绝', () => {
  for (const raw of [
    '',
    'changes.summary?seq=1',
    '//evil.example/api/changes.summary?seq=1',
    'https://evil.example/api/changes.summary?seq=1',
    '/api/changes.summary?seq=1#frag',
    '  /api/changes.summary?seq=1',
  ]) {
    const result = readAssetTarget(raw)
    assert.equal(result.ok, false, JSON.stringify(raw))
    assert.ok(['bad-path', 'path-not-allowed'].includes(result.reason), raw)
  }
})

test('非字符串与超长输入拒绝（不抛异常）', () => {
  for (const raw of [null, undefined, 42, {}, [], true]) {
    assert.equal(readAssetTarget(raw).ok, false)
  }
  const long = `/api/changes.summary?sessionId=${'x'.repeat(4096)}`
  assert.equal(readAssetTarget(long).ok, false)
  assert.equal(readAssetTarget(long).reason, 'bad-path')
})

test('编码过的 query 保留原样，不做二次编码', () => {
  const raw = '/api/changes.diff?sessionId=session-abc&seq=7&index=0&label=%E4%B8%AD%E6%96%87'
  const result = readAssetTarget(raw)
  assert.equal(result.ok, true)
  assert.equal(result.value, raw)
})
