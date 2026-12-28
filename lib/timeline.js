/**
 * 时间线（Timeline）写通道转发：把远端会话的时间线编辑/语言同步转给会话所属 Host。
 *
 * 为什么需要它：0.3.0 的实验性时间线插件通过 Connection 的**命名通道**收发消息
 * （不是 `/api/...`，也不走 `remote.mux`）：`POST /timeline/<method>`，正文是
 * `{ type: 'client-request', rpcId, method, payload }`，响应是
 * `{ type: 'server-response', rpcId, result }`。这个通道由每个 Host 自己挂载，
 * 且只接受本机 owner；浏览器里对远端会话的时间线操作（打开/暂停任务、标注、
 * 导入导出等）直接发 `/timeline/edit` 只会打到本机 Host，远端会话在远端找不到，
 * 表现为 `session "…" not found`。
 *
 *   浏览器 ──POST /dsh-multihost/api/hosts/<id>/timeline──▶ 本机插件
 *          ──POST <origin>/timeline/<method>──────────▶ 远端
 *
 * 只放行时间线客户端实际用到的两个方法：
 *   - `edit`：用户亲手提交的时间线编辑（导入/移除/暂停继续/优先级/标注/交付）；
 *   - `locale`：浏览器语言同步（本机也会照常发给本机 Host，并尽力广播给在线远端）。
 * 其余方法一律拒绝。`edit` 的 `sessionId` 必须先在本机快照里确认属于该 Host，
 * 避免把任意会话 id 转发过去。读路径（任务树/报告/时间线进度条）走的是
 * `session/control` 投影与 `session/events`，不需要这条写通道。
 */

import { callRemoteChannel } from './remote.js'

/** 官方时间线客户端使用的通道名（`/timeline`）。 */
export const TIMELINE_CHANNEL = '/timeline'

/** 放行的方法：客户端只发这两个。 */
export const TIMELINE_METHODS = Object.freeze(['edit', 'locale'])

// 与官方 schema 对齐：sessionId 上限 256；语言短字符串。
const MAX_SESSION_ID = 256
const MAX_LOCALE = 64

/**
 * 方法名是否在放行范围内。
 * @param {unknown} method
 * @returns {boolean}
 */
export function isTimelineMethod(method) {
  return typeof method === 'string' && TIMELINE_METHODS.includes(method)
}

/**
 * 校验 `/hosts/<id>/timeline` 的调用信封；通过返回 null，否则返回理由。
 *
 * 单独导出便于单测：路由只接受 `{ method, payload }`。
 * - `edit`：payload 必须是普通对象，且 `sessionId` 是非空字符串（≤256）；
 * - `locale`：payload 是非空语言字符串（≤64）。
 *
 * @param {unknown} method
 * @param {unknown} payload
 * @returns {string | null} 错误原因；合法时为 null
 */
export function validateTimelineCall(method, payload) {
  if (!isTimelineMethod(method)) return 'method 不在白名单：edit / locale'
  if (method === 'edit') {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return 'payload 必须是普通对象'
    }
    const sessionId = payload.sessionId
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > MAX_SESSION_ID) {
      return 'edit.sessionId 不合法'
    }
    return null
  }
  if (typeof payload !== 'string' || !payload.trim() || payload.length > MAX_LOCALE) {
    return 'locale 不合法'
  }
  return null
}

/**
 * 把时间线调用转发给远端 Host。
 *
 * @param {object} host 注册表里的 Host（`origin` + `cookie`）
 * @param {'edit'|'locale'} method
 * @param {object|string} payload
 * @param {{ timeoutMs?: number, cookie?: string | null }} [options]
 * @returns {Promise<{ ok: true, result: object }
 *   | { ok: false, code: string, message: string }>}
 */
export async function callTimeline(host, method, payload, options = {}) {
  return callRemoteChannel(host, TIMELINE_CHANNEL, method, payload, options)
}
