/**
 * 远端会话历史流桥：把一个远端 Host 的 `session/follow` 流接到本机浏览器。
 *
 * 为什么需要它：官方右侧栏的「计划」页签靠 `remote.follow()` 读 opening
 * snapshot（`{type:'snapshot', records, hasMore, cursor}`），再用
 * `session/page` 往前翻页找提交的那份计划。`follow` 是**流**端点，不能走
 * `/hosts/<id>/rpc` 的 HTTP 信封；不代理它，页面就永远停在「正在读取计划…」。
 *
 *   浏览器 ──WS /dsh-multihost/api/follow?hostId=&sessionId=──▶ 本机插件
 *          ──mux `session/follow`──▶ 远端
 *
 * 只转发 `session/follow` 这一个端点；单向（远端 → 浏览器），不上行、不写远端。
 * 地址只接受两种形状（与官方 `parsePlanAddress` 一致）：
 *   - 顶层会话：`sessionId`
 *   - 子代理会话：`parent` + `child` + `mode`
 */

import { createReadonlyStreamUpgrade } from './bridge.js'

const SUBAGENT_MODES = new Set(['one-shot', 'continuable', 'unknown'])
const MAX_ID_LENGTH = 200

/** 远端裸 id：只允许可见 ASCII，避免把奇怪的东西拼进 args。 */
function cleanId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return null
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) return null
  return trimmed
}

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
  const sessionId = cleanId(params.get('sessionId'))
  if (sessionId) return { request: { address: { kind: 'session', sessionId } } }
  const parentSessionId = cleanId(params.get('parent'))
  const childSessionId = cleanId(params.get('child'))
  const mode = params.get('mode')
  if (!parentSessionId || !childSessionId || !mode || !SUBAGENT_MODES.has(mode)) return null
  return { request: { address: { kind: 'subagent', parentSessionId, childSessionId, mode } } }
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
