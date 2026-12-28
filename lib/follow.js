/**
 * 远端会话历史流桥：把一个远端 Host 的 `session/follow` 流接到本机浏览器。
 *
 * 0.3.0 的「计划」页签已改用 `session/events` 的 `cursor` 起点，再经
 * `session/events` 翻页，不再调用 `remote.follow()`；这个桥只保留兼容旧 Host/
 * 旧调用方（opening snapshot `{type:'snapshot', records, hasMore, cursor}`）。
 * `follow` 是**流**端点，不能走 `/hosts/<id>/rpc` 的 HTTP 信封；旧调用方仍靠它
 * 读第一帧 snapshot，否则页面停在「正在读取计划…」。
 *
 *   浏览器 ──WS /dsh-multihost/api/follow?hostId=&sessionId=──▶ 本机插件
 *          ──mux `session/follow`──▶ 远端
 *
 * 只转发 `session/follow` 这一个端点；单向（远端 → 浏览器），不上行、不写远端。
 * 地址只接受两种形状（对应官方 `SessionFollowRequest` 的 oneOf）：
 *   - 顶层会话：`sessionId`
 *   - 子代理会话：`parent` + `child` + `mode`
 */

import { createReadonlyStreamUpgrade } from './bridge.js'
import { cleanId } from './identity.js'

const SUBAGENT_MODES = new Set(['one-shot', 'continuable', 'unknown'])

/**
 * 从查询参数拼出 `session/follow` 的请求体（`request` 那一个命名参数）。
 *
 * 单独导出是为了单测：地址形状不对时必须返回 null（拒绝），而不是把
 * 半成品地址转给远端。
 *
 * @param {URLSearchParams} params 查询参数。
 * @returns {{ request: object } | null} args，或 null 表示拒绝。
 */
export function buildFollowArgs(params) {
  let request = null
  const sessionId = cleanId(params.get('sessionId'))
  if (sessionId) {
    request = { address: { kind: 'session', sessionId } }
  } else {
    const parentSessionId = cleanId(params.get('parent'))
    const childSessionId = cleanId(params.get('child'))
    const mode = params.get('mode')
    if (!parentSessionId || !childSessionId || !mode || !SUBAGENT_MODES.has(mode)) return null
    request = { address: { kind: 'subagent', parentSessionId, childSessionId, mode } }
  }
  // 0.4.0 的官方事件流会带 activate / assistantStream 等字段；丢掉它们会让
  // 要求 assistantStream 的调用校验失败（opening snapshot 缺 opted-in baseline）。
  if (params.get('activate') === '1') request.activate = true
  if (params.get('assistantStream') === '1') request.assistantStream = true
  const maxMessagesRaw = params.get('maxMessages')
  if (maxMessagesRaw !== null && maxMessagesRaw !== '') {
    const maxMessages = Number(maxMessagesRaw)
    if (Number.isInteger(maxMessages) && maxMessages > 0 && maxMessages <= 1000) request.maxMessages = maxMessages
  }
  const turnWindowRaw = params.get('turnWindow')
  if (turnWindowRaw !== null && turnWindowRaw !== '') {
    let turnWindow
    try {
      turnWindow = JSON.parse(turnWindowRaw)
    } catch {
      return null
    }
    if (!turnWindow || typeof turnWindow !== 'object' || Array.isArray(turnWindow)) return null
    const minMessages = Number(turnWindow.minMessages)
    const minTurns = Number(turnWindow.minTurns)
    if (!Number.isInteger(minMessages) || minMessages <= 0 || !Number.isInteger(minTurns) || minTurns <= 0) return null
    request.turnWindow = { minMessages, minTurns }
  }
  return { request }
}

/**
 * 生成 upgrade handler。
 *
 * @param {{ getHost: (id: string) => object|null }} peers Host 注册表。
 * @param {{ requestTimeoutMs?: number }} config 插件配置。
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => Promise<void>}
 */
export function createFollowUpgrade(peers, config) {
  return createReadonlyStreamUpgrade(peers, config, {
    badRequestReason: 'bad-address',
    resolveRequest: (url) => {
      const args = buildFollowArgs(url.searchParams)
      return args ? { endpoint: 'session/follow', payload: args } : null
    },
  })
}
