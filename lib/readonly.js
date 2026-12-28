/**
 * 远端只读流桥（0.4.0 新增的会话/工作树/终端名册/提问等待流）。
 *
 * 这些端点在 0.4.0 的官方客户端里都是 stream：
 *   - `worktreeUi/follow`：新会话工作树状态（新建会话选项、创建卡片、恢复）。
 *   - `terminal/watch`：会话的终端名册（右侧栏终端恢复/同步）。
 *   - `userQuestions/attachWait`、`userQuestions/watchTimeout`：定时提问的
 *     前台等待与倒计时观察。
 *   - `session/searchStream`：侧边栏会话内容搜索的远端分页。
 *
 * 全部只读、单向（远端 → 浏览器）；端点按严格白名单解析，查询参数里只接受
 * 已约定字段。流不可走 `/hosts/<id>/rpc` 的 HTTP 信封（会 signature-invalid），
 * 所以统一挂在本机插件的 WS 桥上：
 *
 *   浏览器 ──WS /dsh-multihost/api/stream?hostId=&endpoint=…──▶ 本机插件
 *          ──mux <endpoint>──▶ 远端
 */

import { createReadonlyStreamUpgrade } from './bridge.js'
import { cleanId, remoteSessionId } from './identity.js'

const SEARCH_ARCHIVED = new Set(['exclude', 'include', 'only'])
const MAX_SEARCH_QUERY = 2048
const MAX_SEARCH_SEEN = 500

/**
 * 查询参数 → 远端 mux 的 `{ endpoint, payload }`。
 *
 * 单独导出便于单测：端点不在白名单、必填 id 缺失或参数畸形一律返回 null
 * （拒绝），不会把半成品请求转给远端。
 *
 * @param {URLSearchParams} params 查询参数。
 * @returns {{ endpoint: string, payload: object } | null}
 */
export function buildReadonlyRequest(params) {
  const endpoint = params.get('endpoint') ?? ''
  if (endpoint === 'worktreeUi/follow' || endpoint === 'terminal/watch') {
    const sessionId = remoteSessionId(params.get('sessionId'))
    if (!sessionId) return null
    return { endpoint, payload: { sessionId } }
  }
  if (endpoint === 'userQuestions/attachWait') {
    const sessionId = remoteSessionId(params.get('sessionId'))
    const callId = cleanId(params.get('callId'))
    if (!sessionId || !callId) return null
    // wire 参数名是 lookup 的 agentId（不是 sessionId）。
    return { endpoint, payload: { agentId: sessionId, callId } }
  }
  if (endpoint === 'userQuestions/watchTimeout') {
    const sessionId = remoteSessionId(params.get('sessionId'))
    const id = cleanId(params.get('id'))
    if (!sessionId || !id) return null
    return { endpoint, payload: { agentId: sessionId, id } }
  }
  if (endpoint === 'session/searchStream') {
    const request = buildSearchRequest(params)
    return request ? { endpoint, payload: { request } } : null
  }
  return null
}

/**
 * 从查询参数构造 `SessionSearchStreamRequest`。
 *
 * `seen` 是一个 JSON 数组（每个 Host 自己的裸会话 id 列表）；其它字段按
 * UI 的请求形状透传。查询体过大或类型不对直接拒绝。
 *
 * @param {URLSearchParams} params
 * @returns {object | null}
 */
export function buildSearchRequest(params) {
  const query = params.get('query') ?? ''
  if (!query || query.length > MAX_SEARCH_QUERY) return null
  const request = { query }
  const archived = params.get('archived')
  if (archived !== null && archived !== '') {
    if (!SEARCH_ARCHIVED.has(archived)) return null
    request.archived = archived
  }
  const expanded = params.get('expanded')
  if (expanded === '1' || expanded === 'true') request.expanded = true
  const continuation = params.get('continuation')
  if (continuation === '1' || continuation === 'true') request.continuation = true
  const seenRaw = params.get('seen')
  if (seenRaw !== null && seenRaw !== '') {
    let seen
    try {
      seen = JSON.parse(seenRaw)
    } catch {
      return null
    }
    if (!Array.isArray(seen) || seen.length > MAX_SEARCH_SEEN) return null
    const cleaned = []
    for (const item of seen) {
      const id = remoteSessionId(typeof item === 'string' ? item : '')
      if (!id) return null
      cleaned.push(id)
    }
    if (cleaned.length > 0) request.seen = cleaned
  }
  return request
}

/**
 * 生成 `/api/stream` 的 upgrade handler。
 * @param {{ getHost: (id: string) => object|null }} peers
 * @param {{ requestTimeoutMs?: number }} config
 */
export function createReadonlyStreamUpgradeForOrigin(peers, config) {
  return createReadonlyStreamUpgrade(peers, config, {
    badRequestReason: 'bad-stream-request',
    resolveRequest: (url) => buildReadonlyRequest(url.searchParams),
  })
}
