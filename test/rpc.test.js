import test from 'node:test'
import assert from 'node:assert/strict'

import { isAllowedRpc, isPlainArgs, RPC_ALLOWLIST } from '../lib/rpc.js'

test('白名单放行已知端点', () => {
  for (const endpoint of [
    'session/prompt',
    'session/create',
    'session/cancel',
    'session/updateQueue',
    'session/fork',
    'session/selectModel',
    'session/modelCatalog',
    'agentPresets/composed', // 只读：会话当前组合所用的预设
    'agentPresets/label', // 只读：会话已记录预设的显示元数据
    'agentPresets/select', // 用户在会话里亲手切换预设
    'agentTeams/setEnabled', // 模型菜单的团队协作开关（用户亲手切换）
    'goals/get', // 远端 goal 条带：读激活状态
    'goals/edit', // 用户亲手编辑目标
    'goals/pause',
    'goals/resume',
    'goals/clear',
    'actionCards/act', // 「暂不需要」/卡片动作（用户亲手点）
    'subagents/selectModelByUser', // 子代理模型选择（用户亲手选）
    'subagents/prompt', // 用户在子代理会话里发消息/续聊
    'subagents/interruptByUser', // 用户亲手中断子代理
    'sessionFeedback/record', // 会话级反馈（用户亲手提交）
    'sessionStatus/mark', // 远端会话已读/未读（用户右键标记）
    'session/attachment', // 只读：远端消息里的图片按 attachmentId 取字节
    'workspace/rename',
    'workspace/delete',
    'workspace/archiveAllSessions', // 工作区菜单「归档所有会话」（用户亲手点）
    'workspace/archiveSession',
    'workspace/pinSession',
    'directoryPicker/list',
    'fileUploads/upload', // 远端非图片附件上传（lookup 参数 agentId）
    'session/attachment',
    'commands/list', // T4 远端斜杠命令
    'commands/execute',
    'workspaceFiles/list', // T17 远端文件面板（只读）
    'workspaceFiles/read',
    'workspaceFiles/stat',
    'fileReferences/list', // 「@」补全
    'sessionReferenceResolver/candidates',
    'skills/list',
    'session/events', // 只读：会话历史页
    'session/resumeQueue', // 队列恢复（用户亲手点）
    'userQuestions/answer', // 远端会话的 inbox 提问回答（用户亲手提交）
    'userQuestions/holdTimeout', // 定时提问保持（用户手势）
    'workspace/updateEnvironment', // 编辑工作区文件夹（用户保存）
    'workspace/checkResources', // 只读：文件夹可用性检查
    'workspaceFiles/search', // 只读：远端文件面板搜索
    'worktreeUi/requestWorktree', // 工作树选项（用户勾选/改基准）
    'worktreeUi/cancelWorktree',
    'worktreeUi/stopCreation',
    'worktreeUi/retryWorktree',
    'worktreeUi/restoreWorktree',
    'worktreeUi/continueInProject',
    'worktreeUi/revisit', // 只读
    'worktreeUi/worktreeBases', // 只读
    'worktreeUi/worktreeCleanup', // 只读
    'messageFeedback/list', // 回复下的 👍/👎 状态（按会话读）
    'messageFeedback/put', // 用户亲手点评分才写
    'messageFeedback/delete',
  ]) {
    assert.equal(isAllowedRpc(endpoint), true, endpoint + ' 应放行')
  }
})

test('白名单拒绝流式与未知端点', () => {
  for (const endpoint of [
    'workspace/follow', // 流式，只走 WS mux
    'session/follow',
    'session/control',
    'session/searchStream',
    'worktreeUi/follow',
    'terminal/watch',
    'userQuestions/attachWait',
    'userQuestions/watchTimeout',
    '$events',
    'workspace/initializeDefault',
    'directoryPicker/pick',
    'directoryPicker/createDirectory',
    'settings/mutate',
    'credentials/set',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isAllowedRpc(endpoint), false, String(endpoint) + ' 应拒绝')
  }
})

test('白名单不含读端点与危险端点', () => {
  assert.ok(!RPC_ALLOWLIST.has('session/list'))
  // 预设名册与定义查看保持本机用途，不转发到远端
  assert.ok(!RPC_ALLOWLIST.has('agentPresets/list'))
  assert.ok(!RPC_ALLOWLIST.has('agentPresets/read'))
  assert.ok(!RPC_ALLOWLIST.has('workspace/follow'))
  assert.ok(!RPC_ALLOWLIST.has('settings/replace'))
  // 目录浏览只放行只读 list：pick 会弹远端桌面对话框，createDirectory 是写操作
  assert.ok(!RPC_ALLOWLIST.has('directoryPicker/pick'))
  assert.ok(!RPC_ALLOWLIST.has('directoryPicker/createDirectory'))
})

test('isPlainArgs 只收普通对象', () => {
  assert.equal(isPlainArgs(undefined), true)
  assert.equal(isPlainArgs({}), true)
  assert.equal(isPlainArgs({ request: { sessionId: 's' } }), true)
  assert.equal(isPlainArgs([]), false)
  assert.equal(isPlainArgs(null), false)
  assert.equal(isPlainArgs('x'), false)
  assert.equal(isPlainArgs(3), false)
})
