import test from 'node:test'
import assert from 'node:assert/strict'

import { buildForgeRequest } from '../lib/forge.js'

/**
 * forge 面板桥只放行一个只读流端点：`forgePanel/follow`。
 * 缺 sessionId 必须拒绝——否则等于给远端开了一个任意流端点代理。
 */

test('forgePanel/follow：sessionId 必填', () => {
  assert.deepEqual(buildForgeRequest(new URLSearchParams('sessionId=session-a')), {
    endpoint: 'forgePanel/follow',
    payload: { sessionId: 'session-a' },
  })
  assert.equal(buildForgeRequest(new URLSearchParams('sessionId=')), null)
  assert.equal(buildForgeRequest(new URLSearchParams('')), null)
})

test('联邦虚拟会话 id 会剥成远端裸 id', () => {
  assert.deepEqual(buildForgeRequest(new URLSearchParams('sessionId=multihost:h_1:sess:session-a')), {
    endpoint: 'forgePanel/follow',
    payload: { sessionId: 'session-a' },
  })
})

test('sessionId 只接受可见 ASCII，防止把奇怪内容拼进 args', () => {
  assert.equal(buildForgeRequest(new URLSearchParams('sessionId=%3Cscript%3E')), null)
  assert.equal(buildForgeRequest(new URLSearchParams('sessionId=a%20b')), null)
  assert.equal(buildForgeRequest(new URLSearchParams(`sessionId=${'x'.repeat(201)}`)), null)
})

test('子代理裸 id 原样放行', () => {
  assert.deepEqual(buildForgeRequest(new URLSearchParams('sessionId=49891637-1b2c-4d5e-8f90-abcdef123456')), {
    endpoint: 'forgePanel/follow',
    payload: { sessionId: '49891637-1b2c-4d5e-8f90-abcdef123456' },
  })
})
