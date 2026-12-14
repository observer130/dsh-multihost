/**
 * 远端 forge 面板流桥：把一个远端 Host 的 `forgePanel/follow` 流接到本机浏览器。
 *
 * 为什么需要它：官方会话面板「环境」卡片（分支 / 工作树 / 变更请求）的数据源是
 * `ctx.remote.forgePanel.follow(sessionId)`。这条流只在会话所属 Host 上有数据，
 * 远端会话不代理就永远拿不到第一帧——ConnectionRow 会一直显示「状态已停止更新
 * Git 与变更请求信息可能已过时」，CheckoutRow / 变更请求列表也不出现。
 *
 *   浏览器 ──WS /dsh-multihost/api/forge?hostId=&sessionId=──▶ 本机插件
 *          ──mux `forgePanel/follow`──▶ 远端
 *
 * 只转发这一个**只读**流端点；单向（远端 → 浏览器），不上行、不写远端。
 * 每帧是完整的 ForgePanelState（首帧 checkout 可能是 pending，随后 ready）。
 */

import { createReadonlyStreamUpgrade } from './bridge.js'
import { remoteSessionId } from './identity.js'

/**
 * 查询参数 → mux `open` 帧的 payload。
 *
 * 单独导出是为了单测：缺 sessionId 必须返回 null（拒绝），
 * 而不是把半成品请求转给远端。
 *
 * @param {URLSearchParams} params 查询参数。
 * @returns {{ endpoint: string, payload: { sessionId: string } } | null}
 */
export function buildForgeRequest(params) {
  const sessionId = remoteSessionId(params.get('sessionId'))
  if (!sessionId) return null
  return { endpoint: 'forgePanel/follow', payload: { sessionId } }
}

/**
 * 生成 upgrade handler。
 *
 * @param {{ getHost: (id: string) => object|null }} peers Host 注册表。
 * @param {{ requestTimeoutMs?: number }} config 插件配置。
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => Promise<void>}
 */
export function createForgeUpgrade(peers, config) {
  return createReadonlyStreamUpgrade(peers, config, {
    badRequestReason: 'bad-session',
    resolveRequest: (url) => buildForgeRequest(url.searchParams),
  })
}
