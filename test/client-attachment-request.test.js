import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

const REF = Object.freeze({
  attachmentId: 'att_1',
  mediaType: 'image/png',
  bytes: 68,
  width: 1,
  height: 1,
})

test('attachmentRequest: 整条图片引用作为 attachment，而不是它的 attachmentId', async () => {
  const { attachmentRequest } = await loadClientModule()
  const request = attachmentRequest('s1', REF)
  assert.deepEqual(request, { sessionId: 's1', attachment: REF })
  assert.equal(request.attachment, REF)
})

test('attachmentRequest: 旧字符串形态或缺 attachmentId 时返回 null', async () => {
  const { attachmentRequest } = await loadClientModule()
  assert.equal(attachmentRequest('s1', 'att_1'), null)
  assert.equal(attachmentRequest('s1', null), null)
  assert.equal(attachmentRequest('s1', {}), null)
  assert.equal(attachmentRequest('s1', { attachmentId: '' }), null)
})
