/**
 * 远端 RPC 白名单：`POST /hosts/<id>/rpc` 只放行这张表里的端点。
 *
 * 流式端点（workspace/follow、session/follow、session/control、$events）不在此列——
 * 它们只能走 WS mux（见 stream.js readWorkspaceBaseline），HTTP RPC 信封会
 * `gateway/signature-invalid`。directoryPicker 只放行只读的 list（选远端目录用），
 * pick（弹远端桌面对话框）与 createDirectory 不放行。
 */

export const RPC_ALLOWLIST = new Set([
  // 会话（读已在 /session 路由，这里放写与模型）
  'session/create',
  'session/prompt',
  'session/cancel',
  'session/updateQueue',
  'session/fork',
  'session/rename',
  'session/selectModel',
  'session/modelCatalog',
  // 0.2.3 起模型目录改名 `models/catalog`；旧端点只作异常路径回退，
  // 两个都只读。
  'models/catalog',
  // 智能体团队协作开关：用户在远端会话的模型菜单里亲手切换才发出，
  // 参数是 lookup 形状 `{ agentId, enabled }`。只改该会话的 Team 模式，
  // 任务板与模式经 `session/control` 投影回来，不写侧栏快照。
  'agentTeams/setEnabled',
  // 0.2.3 会话级新能力，全部由用户亲手触发：
  //   goals/*                     目标条带的编辑/暂停/继续/清除
  //   actionCards/act             action card 的「暂不需要」/卡片动作
  //   subagents/selectModelByUser 子代理模型选择
  //   sessionFeedback/record      会话级反馈
  'goals/get',
  'goals/edit',
  'goals/pause',
  'goals/resume',
  'goals/clear',
  'actionCards/act',
  'subagents/selectModelByUser',
  'sessionFeedback/record',
  // 0.2.3 已读/未读：用户右键标记时同步到远端 Host（旧端点没有则回退 reading）。
  'sessionStatus/mark',
  // 会话投影：子代理目录 / plan 状态 / todo 都从这里读；只读。
  'session/projections',
  // 会话历史翻页（只读）：计划页签用 follow 的 snapshot 起点往前翻。
  'session/page',
  // 注意：0.2.2 起官方客户端改调 `session/events` 读历史页；旧端点没有
  // `session/events` 时，客户端半把它翻译成这里的 `session/page`（补 throughSeq、
  // 补 cursor），不往白名单里加新端点。该翻译只作异常路径防御。
  // 会话附件（只读）：消息里的图片按 attachmentId 取回 base64
  'session/attachment',
  // 工作区
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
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
  // T4 远端斜杠命令（lookup 参数 agentId）
  'commands/list',
  'commands/execute',
  // T17 远端工作区文件（只读；lookup 参数 workspaceFileScopeId）
  // read 的 range 是严格必填（可 {}）。
  'workspaceFiles/list',
  'workspaceFiles/read',
  // 文本预览走 read；图片/PDF/Office 的字节走 readBytes（multipart → base64）
  'workspaceFiles/readBytes',
  'workspaceFiles/stat',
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
  // 0.3.0 新增「收回终端」：用户在远端终端标签上亲手点确认后才发生。
  'terminal/handBack',
  // 用户提问（inbox 里可回答的卡片）：把结构化答案送回该会话所属 Host。
  // 只放行 answer；attachWait 是流式端点，走 WS，不在 HTTP 白名单里。
  'userQuestions/answer',
  // 消息反馈（每条回复下的 👍/👎 与反馈详情）：按会话读/写。
  // list 是只读；put/delete 只在用户**亲手点**评分/删除时发生（跨机写的例外，
  // 与终端、定时任务同一口径：没有后台写入）。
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
