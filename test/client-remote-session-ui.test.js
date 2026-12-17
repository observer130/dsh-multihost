/**
 * 远端主视图的原生 UI 规则：会话作用域 slot 只保留 dsh 官方和本插件条目。
 *
 * 回归背景：billion-context 往 `conversation.view` 注册了「上下文」页签，
 * 官方页签表是全局 slot 读路径，不区分当前会话在本地还是远端；不看主视图
 * 归属就会把本地插件的按钮带进远端会话，点击后在远端 / 本机之间错配。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

const official = (id) => ({ module: '@deepseek-ai/dsh-client-ui-conversation', options: { id } })
const self = (id) => ({ module: 'dsh-multihost', options: { id } })
const thirdParty = (id, module = 'billion-context') => ({ module, options: { id } })

test('远端主视图的会话作用域 slot 过滤掉第三方条目，保留官方与本插件', async () => {
  const { filterRemoteSessionSlotEntries } = await loadClientModule()
  const entries = [official('chat'), thirdParty('bili-context'), self('remote-dot'), official('trajectory')]

  const filtered = filterRemoteSessionSlotEntries(entries, true, true)

  assert.deepEqual(filtered.map((entry) => entry.options.id), ['chat', 'remote-dot', 'trajectory'])
})

test('本机主视图、root 作用域 slot 与空列表保持原样', async () => {
  const { filterRemoteSessionSlotEntries } = await loadClientModule()
  const entries = [official('chat'), thirdParty('bili-context')]

  assert.equal(filterRemoteSessionSlotEntries(entries, false, true), entries, '本机主视图不过滤')
  assert.equal(filterRemoteSessionSlotEntries(entries, true, false), entries, 'root slot 不过滤')
  assert.equal(filterRemoteSessionSlotEntries([], true, true).length, 0)
})

test('没有 module 信息的条目在远端按第三方处理，含空 module 也不误留', async () => {
  const { filterRemoteSessionSlotEntries } = await loadClientModule()
  const entries = [official('chat'), { options: { id: 'unknown' } }, { module: '', options: { id: 'empty' } }]

  const filtered = filterRemoteSessionSlotEntries(entries, true, true)

  assert.deepEqual(filtered.map((entry) => entry.options.id), ['chat'])
})

test('没有需要过滤的条目时返回原数组，避免无谓触发官方快照更新', async () => {
  const { filterRemoteSessionSlotEntries } = await loadClientModule()
  const entries = [official('chat'), self('remote-dot')]

  assert.equal(filterRemoteSessionSlotEntries(entries, true, true), entries)
})
