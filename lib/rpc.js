/**
 * 远端 RPC 白名单：`POST /hosts/<id>/rpc` 只放行这张表里的端点。
 *
 * 流式端点（如 workspace/follow、session/follow、session/control、$events，以及
 * `/api/stream` 的只读流）不在此列——它们只能走 WS mux（见 stream.js 的
 * openRemoteStream / readWorkspaceBaseline），HTTP RPC 信封会 `gateway/signature-invalid`。
 * directoryPicker 只放行只读的 list（选远端目录用），
 * pick（弹远端桌面对话框）与 createDirectory 不放行。
 */

export const RPC_ALLOWLIST = new Set([
  // 会话：写操作与模型目录
  'session/create',
  'session/prompt',
  'session/resumeQueue',
  'session/cancel',
  'session/updateQueue',
  'session/fork',
  'session/rename',
  'session/selectModel',
  'session/modelCatalog',
  // 模型目录优先读 `models/catalog`；`session/modelCatalog` 只作异常路径回退，
  // 两个都只读。
  'models/catalog',
  // 智能体预设（会话里展示与切换预设）：
  //   composed 只读：读取会话当前 Agent 组合所用的预设 id（日志可能尚未记录）。
  //   label    只读：读取会话已记录预设的显示元数据。
  //   select   用户在会话里亲手切换预设（显式动作）；运行中或已开始对话时由 Host 拒绝。
  // 预设名册与定义查看（list/read）仍按本机用途处理，不加入。
  'agentPresets/composed',
  'agentPresets/label',
  'agentPresets/select',
  // 智能体团队协作开关：用户在远端会话的模型菜单里亲手切换才发出，
  // 参数是 lookup 形状 `{ agentId, enabled }`。只改该会话的 Team 模式，
  // 任务板与模式经 `session/control` 投影回来，不写侧栏快照。
  'agentTeams/setEnabled',
  // 会话级能力，全部由用户亲手触发：
  //   goals/*                     目标条带的编辑/暂停/继续/清除
  //   actionCards/act             action card 的「暂不需要」/卡片动作
  //   subagents/selectModelByUser 子代理模型选择
  //   subagents/prompt            用户在子代理会话里发消息/续聊（显式动作，单 request）
  //   subagents/interruptByUser   用户亲手中断运行中的子代理（显式动作）
  //   sessionFeedback/record      会话级反馈
  'goals/get',
  'goals/edit',
  'goals/pause',
  'goals/resume',
  'goals/clear',
  'actionCards/act',
  'subagents/selectModelByUser',
  'subagents/prompt',
  'subagents/interruptByUser',
  'sessionFeedback/record',
  // 已读/未读：用户右键标记时同步到远端 Host（端点不可用时回退本机兼容记录）。
  'sessionStatus/mark',
  // 会话投影：子代理目录 / plan 状态 / todo 都从这里读；只读。
  'session/projections',
  // 会话历史页（只读）：官方计划页签和插件都读 `session/events`。
  // 请求是 SessionPageRequest，返回带 cursor 的页。
  'session/events',
  // 会话附件（只读）：消息里的图片按 attachmentId 取回 base64
  'session/attachment',
  // 工作区
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
  // 工作区环境：用户在工作区编辑对话框里改文件夹列表（显式动作），
  // checkResources 只读（对话框/会话面板的文件夹可用性提示）。
  'workspace/updateEnvironment',
  'workspace/checkResources',
  // 工作区菜单「归档所有会话」：用户在官方侧栏亲手触发；远端有会话仍在运行时
  // 整体拒绝（workspace/sessions-active），不会停止任何会话。
  'workspace/archiveAllSessions',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/pinSession',
  'workspace/unpinSession',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  // 远端目录浏览（只读；用于「添加远端工作区」选目录）
  // 注意 pick 会弹远端桌面对话框，不放行；createDirectory 暂未接 UI，也不放行。
  'directoryPicker/list',
  // 远端文件上传（非图片附件）。参数是 lookup 形状：
  //   { agentId: <sessionId>, request: { data: <base64>, name } }
  // 返回 { receiptId, file }；receiptId 只在该会话作用域内有效。
  'fileUploads/upload',
  // 后台任务终止：用户在远端会话的任务列表里亲手点「终止」才发出（显式动作）。
  // 名册/输出是流端点，走 /api/jobs 的 WS 代理，不在这里。
  'job/kill',
  // 远端斜杠命令（lookup 参数 agentId）
  'commands/list',
  'commands/execute',
  // 远端工作区文件（只读；lookup 参数 workspaceFileScopeId，坐标是
  // WorkspaceLocation { path, hostId? }）。read 的 range 是严格必填（可 {}）。
  'workspaceFiles/list',
  'workspaceFiles/read',
  // 文本预览走 read；图片/PDF/Office 的字节走 readBytes（multipart → base64）
  'workspaceFiles/readBytes',
  'workspaceFiles/stat',
  'workspaceFiles/search',
  // 「@」补全与命令面板的候选源（都只读）：
  //   fileReferences/list                   {agentId, query}  → [{path, kind}]
  //   sessionReferenceResolver/candidates   {agentId, query}  → [{mention, ...}]
  //   skills/list                           {request:{sessionId}} → {skills:[...]}
  'fileReferences/list',
  'sessionReferenceResolver/candidates',
  'skills/list',
  // 远端终端（unary 部分）。双工的 `terminal/attach|retain` 不在这里——
  // 它们只能走 `lib/terminal.js` 的 WS 代理，HTTP 信封会被网关拒绝。
  'terminal/environment',
  'terminal/shells',
  'terminal/list',
  'terminal/create',
  'terminal/rename',
  'terminal/close',
  // 「收回终端」：用户在远端终端标签上亲手点确认后才发生。
  'terminal/handBack',
  // 用户提问（inbox 里可回答的卡片）：把结构化答案送回该会话所属 Host。
  // 只放行 answer 与 holdTimeout（用户保持倒计时）；attachWait/watchTimeout
  // 是流式端点，走 /api/stream 的只读桥，不在 HTTP 白名单里。
  'userQuestions/answer',
  'userQuestions/holdTimeout',
  // 工作树 UI：新建会话选项、创建卡片、恢复/继续项目。全部由官方
  // 工作树 UI 的用户操作触发；follow 是流，走 /api/stream。
  'worktreeUi/cancelWorktree',
  'worktreeUi/continueInProject',
  'worktreeUi/requestWorktree',
  'worktreeUi/restoreWorktree',
  'worktreeUi/retryWorktree',
  'worktreeUi/stopCreation',
  'worktreeUi/revisit',
  'worktreeUi/worktreeBases',
  'worktreeUi/worktreeCleanup',
  // 消息反馈（每条回复下的 👍/👎 与反馈详情）：按会话读/写。
  // list 是只读；put/delete 只在用户**亲手点**评分/删除时发生（与终端、任务终止
  // 一样，属于用户显式触发的跨机写，没有后台写入）。
  'messageFeedback/list',
  'messageFeedback/put',
  'messageFeedback/delete',
  // 定时任务一律不代理：面板只显示本机任务（与「插件」页只列本机插件同理），
  // 远端任务不进场，也就没有需要转发到 Host 的读/写端点。
])

export function isAllowedRpc(endpoint) {
  return typeof endpoint === 'string' && RPC_ALLOWLIST.has(endpoint)
}

/** args 必须是普通对象（可省略）；数组、原始值、null 都拒。 */
export function isPlainArgs(args) {
  if (args === undefined) return true
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false
  const proto = Object.getPrototypeOf(args)
  return proto === Object.prototype || proto === null
}
