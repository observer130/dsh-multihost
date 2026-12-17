import test from 'node:test'
import assert from 'node:assert/strict'

import { CODE } from '../lib/codes.js'
import { classifyGatewayError, errorFromGateway } from '../lib/remote.js'

test('gateway 请求形状错误归为 bad-request', () => {
  assert.equal(classifyGatewayError('gateway/bad-request'), CODE.BAD_REQUEST)
  assert.equal(classifyGatewayError('gateway/arguments-invalid'), CODE.BAD_REQUEST)
  assert.equal(classifyGatewayError('gateway/input-invalid'), CODE.BAD_REQUEST)
  assert.equal(classifyGatewayError('gateway/interactions-forbidden'), CODE.BAD_REQUEST)
})

test('gateway 取消归为 timeout，便于复用可重试路径', () => {
  assert.equal(classifyGatewayError('gateway/cancelled'), CODE.TIMEOUT)
})

test('其余 gateway/* 仍是 incompatible', () => {
  assert.equal(classifyGatewayError('gateway/signature-invalid'), CODE.INCOMPATIBLE)
  assert.equal(classifyGatewayError('gateway/method-unavailable'), CODE.INCOMPATIBLE)
  assert.equal(classifyGatewayError('gateway/not-a-real-code'), CODE.INCOMPATIBLE)
  assert.equal(classifyGatewayError(''), CODE.INCOMPATIBLE)
})

test('非 gateway 的远端业务错误不再冒充版本不兼容', () => {
  assert.equal(classifyGatewayError('session/not-found'), CODE.REMOTE_ERROR)
  assert.equal(classifyGatewayError('workspace/invalid-path'), CODE.REMOTE_ERROR)
})

test('errorFromGateway 保留远端业务码与 details，并限制大小', () => {
  const busy = errorFromGateway({
    error: {
      code: 'workspace/sessions-active',
      message: '2 个会话正在执行任务',
      details: { workspaceId: 'ws-a', sessions: ['s1', 's2'] },
    },
  })
  assert.equal(busy.ok, false)
  assert.equal(busy.code, CODE.REMOTE_ERROR)
  assert.equal(busy.remoteCode, 'workspace/sessions-active')
  assert.equal(busy.message, '2 个会话正在执行任务')
  assert.deepEqual(busy.details, { workspaceId: 'ws-a', sessions: ['s1', 's2'] })

  // 没有 details 时不凭空补字段
  const plain = errorFromGateway({ error: { code: 'workspace/invalid-path', message: 'bad path' } })
  assert.equal(plain.code, CODE.REMOTE_ERROR)
  assert.equal('details' in plain, false)

  // gateway/* 是协议层错误：details 不透传，避免把网关内部细节带进浏览器
  const gateway = errorFromGateway({
    error: { code: 'gateway/signature-invalid', message: 'bad', details: { internal: true } },
  })
  assert.equal(gateway.code, CODE.INCOMPATIBLE)
  assert.equal('details' in gateway, false)

  // 超过上限的 details 丢弃，但业务码仍保留
  const huge = errorFromGateway({
    error: {
      code: 'workspace/sessions-active',
      message: 'too many',
      details: { sessions: Array.from({ length: 5000 }, (_, index) => `session-${index}`) },
    },
  })
  assert.equal(huge.remoteCode, 'workspace/sessions-active')
  assert.equal('details' in huge, false)
})
