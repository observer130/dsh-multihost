/**
 * 远端后台任务流桥：把一个远端 Host 的 `job/list` / `job/follow` 流接到本机浏览器。
 *
 * 为什么需要它：官方会话面板的「后台任务」分栏和任务列表由
 * `ctx.jobs` 客户端服务驱动，它只认本机 Host——`job/list` 是**流**端点，
 * 不带会话数据走 `/api` 普通路由，于是远端会话那一条永远是空的。
 *
 *   浏览器 ──WS /dsh-multihost/api/jobs?hostId=&endpoint=job/list&sessionId=──▶ 本机插件
 *          ──mux `job/list`──▶ 远端
 *
 * 只转发两个**只读**端点：
 *   - `job/list`：该会话的后台任务名册（`{type:'rows', jobs:[…]}`）；
 *   - `job/follow`：单个任务的打开快照与输出（`opened` / `output` / `settled`）。
 *
 * 终止（`job/kill`）不走这里：它是对远端的写操作，由 `/hosts/<id>/rpc` 白名单
 * 单独放行（见 rpc.js），并且只会在用户亲手点「终止」时发生。
 */

import { createReadonlyStreamUpgrade } from './bridge.js'

const MAX_ID_LENGTH = 200
/** 白名单：只认这两个只读流端点。 */
const STREAM_ENDPOINTS = new Set(['job/list', 'job/follow'])

/** 远端裸 id：只允许可见 ASCII，避免把奇怪的东西拼进 args。 */
function cleanId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return null
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) return null
  return trimmed
}

/**
 * 联邦会话 id → 远端裸 id。
 *
 * 官方 `ctx.jobs.watchRows(sessionId)` 传的是 sessions.list 里的行 id；
 * 正常远端行是裸 id，但 blank 行/部分投影可能带 `multihost:<host>:sess:` 前缀。
 * 远端 `job/list` 只认裸 id，这里统一剥掉；没有前缀时原样返回。
 */
export function remoteSessionId(value) {
  const id = cleanId(value)
  if (id === null) return null
  const match = /^multihost:[^:]+:sess:(.+)$/.exec(id)
  return match ? match[1] : id
}

/**
 * 查询参数 → mux `open` 帧的 payload。
 *
 * 单独导出是为了单测：端点不在白名单、或必填 id 缺失时必须返回 null
 * （拒绝），而不是把半成品请求转给远端。
 *
 * @param {URLSearchParams} params 查询参数。
 * @returns {{ endpoint: string, payload: { request: object } } | null}
 */
export function buildJobsRequest(params) {
  const endpoint = params.get('endpoint') ?? ''
  if (!STREAM_ENDPOINTS.has(endpoint)) return null
  const sessionId = remoteSessionId(params.get('sessionId'))
  if (endpoint === 'job/list') {
    if (!sessionId) return null
    return { endpoint, payload: { request: { sessionId } } }
  }
  const jobId = cleanId(params.get('jobId'))
  if (!jobId) return null
  const request = { jobId }
  if (sessionId) request.sessionId = sessionId
  const fromRaw = params.get('from')
  if (fromRaw !== null && fromRaw !== '') {
    const from = Number(fromRaw)
    if (Number.isFinite(from) && from >= 0) request.from = from
  }
  return { endpoint, payload: { request } }
}

/**
 * 生成 upgrade handler。
 *
 * @param {{ getHost: (id: string) => object|null }} peers Host 注册表。
 * @param {{ requestTimeoutMs?: number }} config 插件配置。
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => Promise<void>}
 */
export function createJobsUpgrade(peers, config) {
  return createReadonlyStreamUpgrade(peers, config, {
    badRequestReason: 'bad-request',
    resolveRequest: (url) => buildJobsRequest(url.searchParams),
  })
}
