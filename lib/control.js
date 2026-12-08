/**
 * 远端只读快照流桥：把远端 Host 的 `session/control` 或
 * `sessionStatus/follow` 流接到本机浏览器。
 *
 * 为什么需要它：计划审阅、用户提问、工具审批这些「会话级交互」不在 `$events`
 * （转发事件）上，而在 `session/control` 的 baseline/replacement 帧里——投影键
 * `userQuestions`、`inbox`、`plan` 都由它推进。官方客户端只为**本机** Connection
 * 开一条这个流，远端会话的投影因此永远是空的。
 *
 *   浏览器 ──WS /dsh-multihost/api/control?hostId=──▶ 本机插件 ──mux `session/control`──▶ 远端
 *
 * 每次只转发一个白名单端点；单向（远端 → 浏览器），不上行、不写远端。
 * WebSocket 握手与生命周期在 bridge.js，这里只声明端点。
 */

import { createReadonlyStreamUpgrade } from './bridge.js'

/**
 * 生成 upgrade handler。
 *
 * @param {{ getHost: (id: string) => object|null }} peers Host 注册表。
 * @param {{ requestTimeoutMs?: number }} config 插件配置。
 * @param {{ endpoint?: string }} [options] 只读快照流端点。
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => Promise<void>}
 */
export function createControlUpgrade(peers, config, { endpoint = 'session/control' } = {}) {
  return createReadonlyStreamUpgrade(peers, config, {
    badRequestReason: 'bad-request',
    resolveRequest: () => ({ endpoint, payload: {} }),
  })
}
